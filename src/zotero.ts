import { type DB, PAPER_TYPES, getMeta, now, setMeta } from "./db.js";

/**
 * Zotero's paper items and attachments, read through the Zotero Web API or holdings-mcp's mirror of it on the
 * LAN (PAPERS_ZOTERO_API), which answers the same requests. Read only: papers-mcp never writes to Zotero
 * (PLAN.md, Decisions: Writes). Each sync asks only for what changed since the library version it last saw.
 */

export interface ZoteroConfig {
  apiBase: string;
  /** users/<id> or groups/<id>. */
  library: string;
  /** For zotero.org only; holdings-mcp ignores it. */
  apiKey?: string;
  timeoutMs?: number;
}

interface Creator { creatorType: string; firstName?: string; lastName?: string; name?: string }
export interface ItemData {
  key: string; itemType: string; title?: string; date?: string; creators?: Creator[]; DOI?: string; extra?: string;
  citationKey?: string; pages?: string; deleted?: boolean | number; parentItem?: string; linkMode?: string;
  contentType?: string; filename?: string; md5?: string | null; mtime?: number | null; dateAdded?: string;
  publicationTitle?: string; proceedingsTitle?: string; bookTitle?: string; institution?: string; university?: string;
  [field: string]: unknown;
}
interface ApiItem { key: string; version: number; data: ItemData }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** GETs with retries for network errors, 429, and 5xx, honouring Backoff and Retry-After. */
export async function zoteroGet(config: ZoteroConfig, path: string, params: Record<string, string | number> = {}): Promise<{ body: unknown; headers: Headers }> {
  const url = new URL(`${config.apiBase.replace(/\/$/, "")}/${config.library}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  for (let attempt = 1; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        headers: { "Zotero-API-Version": "3", ...(config.apiKey ? { "Zotero-API-Key": config.apiKey } : {}) },
        signal: AbortSignal.timeout(config.timeoutMs ?? 90_000),
      });
    } catch (error) {
      if (attempt >= 4) throw new Error(`Zotero (${url.host}) did not answer ${url.pathname}: ${(error as Error).message}`);
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      await res.body?.cancel();
      if (attempt >= 4) throw new Error(`Zotero (${url.host}) answered ${res.status} for ${url.pathname}`);
      const wait = Number(res.headers.get("retry-after") ?? res.headers.get("backoff")) || 2 ** attempt;
      await sleep(wait * 1000);
      continue;
    }
    if (!res.ok) throw new Error(`Zotero (${url.host}) answered ${res.status} for ${url.pathname}: ${(await res.text()).slice(0, 200)}`);
    return { body: await res.json(), headers: res.headers };
  }
}

/** The citekey Better BibTeX assigned: Zotero's field, else the "Citation Key:" line in Extra. */
export function citekeyOf(d: Pick<ItemData, "citationKey" | "extra">): string | null {
  return (d.citationKey || d.extra?.match(/^Citation Key:\s*(\S+)/im)?.[1] || "").trim() || null;
}

const yearOf = (date: string | undefined) => Number(String(date ?? "").match(/\b(\d{4})\b/)?.[1]) || null;

function storeItems(db: DB, items: ApiItem[]): void {
  const item = db.prepare(`INSERT OR REPLACE INTO items (key, version, item_type, title, creators, year, venue, doi, citekey, pages, trashed, data)
    VALUES (@key, @version, @item_type, @title, @creators, @year, @venue, @doi, @citekey, @pages, @trashed, @data)`);
  const attachment = db.prepare(`INSERT OR REPLACE INTO attachments (key, version, parent_key, filename, content_type, link_mode, md5, mtime, trashed, date_added)
    VALUES (@key, @version, @parent_key, @filename, @content_type, @link_mode, @md5, @mtime, @trashed, @date_added)`);
  db.transaction(() => {
    for (const { key, version, data: d } of items) {
      const trashed = d.deleted ? 1 : 0;
      if (d.itemType === "attachment") {
        attachment.run({
          key, version, parent_key: d.parentItem ?? null, filename: d.filename ?? null, content_type: d.contentType ?? null,
          link_mode: d.linkMode ?? null, md5: d.md5 ?? null, mtime: d.mtime ?? null, trashed, date_added: d.dateAdded ?? null,
        });
      } else if ((PAPER_TYPES as readonly string[]).includes(d.itemType)) {
        const doi = d.DOI?.trim() || d.extra?.match(/^DOI:\s*(\S+)/im)?.[1] || null;
        item.run({
          key, version, item_type: d.itemType, title: d.title ?? "", year: yearOf(d.date), doi, citekey: citekeyOf(d), pages: d.pages?.trim() || null, trashed,
          creators: JSON.stringify((d.creators ?? []).map((c) => ({ type: c.creatorType, name: c.name ?? [c.lastName, c.firstName].filter(Boolean).join(", ") }))),
          venue: d.publicationTitle || d.proceedingsTitle || d.bookTitle || d.institution || d.university || null,
          data: JSON.stringify(d),
        });
      }
    }
  })();
}

export interface SyncResult { full: boolean; fetched: number; removed: number; version: number }

/**
 * Brings the paper items and attachments up to date: those changed since the last library version (all of
 * them the first time), then the keys Zotero deleted since. Pages are stored as they arrive and the version
 * saved last, so an interrupted sync repeats its work rather than skipping any.
 */
export async function syncZotero(db: DB, config: ZoteroConfig): Promise<SyncResult> {
  const since = Number(getMeta(db, "zotero_version") ?? 0);
  const full = since === 0;
  try {
    let fetched = 0;
    let version = since;
    for (const itemType of [PAPER_TYPES.join(" || "), "attachment"]) {
      // Zotero may return fewer than asked for, so the next page starts after what actually came back.
      for (let start = 0; ; ) {
        const { body, headers } = await zoteroGet(config, "items", { format: "json", includeTrashed: 1, itemType, since, limit: 100, start });
        const items = body as ApiItem[];
        version = Math.max(version, Number(headers.get("last-modified-version")) || 0);
        storeItems(db, items);
        fetched += items.length;
        start += items.length;
        if (!items.length || start >= Number(headers.get("total-results") ?? start)) break;
      }
    }
    let removed = 0;
    if (!full) {
      const { body } = await zoteroGet(config, "deleted", { since });
      const keys = (body as { items?: string[] }).items ?? [];
      db.transaction(() => {
        for (const key of keys) {
          removed += db.prepare("DELETE FROM items WHERE key = ?").run(key).changes;
          removed += db.prepare("DELETE FROM attachments WHERE key = ?").run(key).changes;
        }
      })();
    }
    setMeta(db, "zotero_version", String(version));
    setMeta(db, "zotero_synced_at", now());
    setMeta(db, "zotero_error", null);
    return { full, fetched, removed, version };
  } catch (error) {
    setMeta(db, "zotero_error", `${now()} ${(error as Error).message}`);
    throw error;
  }
}

/**
 * The library's collections, refetched whole when the library version has moved since they were last fetched
 * (there are few). Returns false, keeping what was stored, when the API in use doesn't serve them: holdings-mcp's
 * mirror answers 404.
 */
export async function syncCollections(db: DB, config: ZoteroConfig): Promise<boolean> {
  const version = getMeta(db, "zotero_version") ?? "0";
  if (getMeta(db, "collections_version") === version) return true;
  const all: { key: string; data: { name?: string; parentCollection?: string | false } }[] = [];
  for (let start = 0; ; ) {
    let got;
    try {
      got = await zoteroGet(config, "collections", { format: "json", limit: 100, start });
    } catch (error) {
      if (/answered 404/.test((error as Error).message)) return false;
      throw error;
    }
    const page = got.body as typeof all;
    all.push(...page);
    start += page.length;
    if (!page.length || start >= Number(got.headers.get("total-results") ?? start)) break;
  }
  const insert = db.prepare("INSERT INTO collections (key, name, parent_key) VALUES (?, ?, ?)");
  db.transaction(() => {
    db.prepare("DELETE FROM collections").run();
    for (const c of all) insert.run(c.key, c.data.name ?? c.key, c.data.parentCollection || null);
    setMeta(db, "collections_version", version);
  })();
  return true;
}

/** The PDF attachments papers-mcp indexes: stored files (not links) under a paper item, neither trashed. */
export interface PaperPdf { key: string; parent_key: string; filename: string | null; md5: string | null }

export function paperPdfs(db: DB): PaperPdf[] {
  return db.prepare(`SELECT a.key, a.parent_key, a.filename, a.md5 FROM attachments a JOIN items i ON i.key = a.parent_key
    WHERE a.content_type = 'application/pdf' AND a.link_mode IN ('imported_file', 'imported_url') AND a.trashed = 0 AND i.trashed = 0
    ORDER BY a.key`).all() as PaperPdf[];
}
