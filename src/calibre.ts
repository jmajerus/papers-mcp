import { createHash } from "node:crypto";
import { type DB, PAPER_TYPES, getMeta, now, setMeta } from "./db.js";
import { LookupError, type Metadata, lookupArxiv, lookupDoi, normalizeDoi, searchReference } from "./lookup.js";
import { type ItemRow, type Stores, ToolError, files } from "./papers.js";
import type { CslItem } from "@jmajerus/citekey";
import { citekeyFor, citekeyForItem, cslOf, cslOfItem, pdfFileName } from "./citekeys.js";
import { ADDED_KEY, type Call as ZoteroCall, filingOf, preparedCalls, sendState } from "./zoteroMcp.js";

/**
 * The Calibre migration (PLAN.md, stage 6; shapes agreed with corpus-mcp, 2026-12-07). Papers in Calibre move to
 * Zotero and papers-mcp:
 *
 * 1. corpus-mcp lists the records that look like papers (GET /api/papers/candidates, with an ETag); each refresh
 *    copies the list into the index (calibre_candidates), so it can be rebuilt.
 * 2. file_calibre_papers matches them: a record already in Zotero gets the Calibre PDF attached if it has none;
 *    the rest become new Zotero items, found by DOI or arXiv id and checked against the record's title. A record
 *    with no identifier, or whose identifier names another work, waits for a person to confirm a match.
 * 3. It returns the zotero-mcp calls for a batch, made once the owner approves. zotero-mcp downloads the PDF from
 *    corpus-mcp itself (ZOTERO_ATTACH_ALLOWED_HOSTS), and a new item gets "Calibre UUID: <uuid>" in Extra, which
 *    is how corpus-mcp and papers-mcp tie the two records together.
 * 4. Each refresh marks a record filed once its Zotero item has an indexed PDF (in data.db's intake table, since
 *    corpus-mcp stops listing a record once it retires it).
 * 5. GET /api/papers/filed tells corpus-mcp which records are filed and indexed here, and which a person returned
 *    as books, so it retires the first and keeps the second.
 */

/** A candidate as corpus-mcp lists it. */
export interface Candidate {
  calibre_uuid: string; book_id: string; title: string; authors: string[]; year: number | null; page_count: number | null; sha256: string | null;
  dois: { doi: string; page: number | null }[]; arxiv: { id: string; page: number | null }[]; isbns: string[]; signals: string[];
  zotero: { library: string; key: string; citekey: string | null; matched_by: string } | null;
}

/** Where a record stands. */
export type CalibreState = "filed" | "returned" | "prepared" | "sending" | "stalled" | "sent" | "confirm" | "attach" | "add" | "match" | "in_zotero_not_paper";

type Call = ZoteroCall;

const ident = (uuid: string) => `calibre:${uuid}`;
const EXTRA_KEY = "Calibre UUID";
const EXTRA_LINE = (uuid: string) => `${EXTRA_KEY}: ${uuid}`;

/** The candidate PDF's URL on corpus-mcp, which zotero-mcp downloads. */
export const fileUrl = (s: Stores, uuid: string) => `${s.config.corpusUrl}/api/papers/candidates/${encodeURIComponent(uuid)}/file`;

/**
 * Copies corpus-mcp's candidates into the index, when they changed (by ETag). Returns why it couldn't, or null.
 * Before corpus-mcp serves the list (404), there are simply none.
 */
export async function syncCandidates(s: Stores): Promise<string | null> {
  // With corpus-mcp off, or no longer serving the list, there are no candidates: an old copy would hand out
  // file URLs that can't be fetched.
  if (!s.config.corpusUrl) {
    clearCandidates(s);
    return null;
  }
  const etag = getMeta(s.db, "calibre_etag");
  let res: Response;
  try {
    res = await fetch(`${s.config.corpusUrl}/api/papers/candidates`, { headers: etag ? { "if-none-match": etag } : {}, signal: AbortSignal.timeout(30_000) });
  } catch (error) {
    return `corpus-mcp didn't answer: ${(error as Error).message}`;
  }
  if (res.status === 304) return null;
  if (res.status === 404) {
    await res.body?.cancel();
    clearCandidates(s);
    return null;
  }
  if (!res.ok) {
    await res.body?.cancel();
    return `corpus-mcp answered ${res.status} for its paper candidates`;
  }
  const body = (await res.json()) as { candidates?: Candidate[] };
  if (!Array.isArray(body.candidates)) return "corpus-mcp's candidates feed has no candidates list";
  const insert = s.db.prepare(`INSERT INTO calibre_candidates (calibre_uuid, book_id, title, authors, year, page_count, sha256, dois, arxiv, isbns, signals, zotero)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  s.db.transaction(() => {
    s.db.prepare("DELETE FROM calibre_candidates").run();
    for (const c of body.candidates!) {
      insert.run(c.calibre_uuid, c.book_id ?? null, c.title ?? "", JSON.stringify(c.authors ?? []), c.year ?? null, c.page_count ?? null, c.sha256 ?? null,
        JSON.stringify(c.dois ?? []), JSON.stringify(c.arxiv ?? []), JSON.stringify(c.isbns ?? []), JSON.stringify(c.signals ?? []), c.zotero ? JSON.stringify(c.zotero) : null);
    }
    setMeta(s.db, "calibre_etag", res.headers.get("etag"));
    setMeta(s.db, "calibre_synced_at", now());
  })();
  return null;
}

function clearCandidates(s: Stores): void {
  s.db.transaction(() => {
    s.db.prepare("DELETE FROM calibre_candidates").run();
    setMeta(s.db, "calibre_etag", null);
  })();
}

interface CandidateRow {
  calibre_uuid: string; book_id: string | null; title: string; authors: string; year: number | null; page_count: number | null; sha256: string | null;
  dois: string; arxiv: string; isbns: string; signals: string; zotero: string | null;
}

const fromRow = (r: CandidateRow): Candidate => ({
  calibre_uuid: r.calibre_uuid, book_id: r.book_id ?? "", title: r.title, authors: JSON.parse(r.authors), year: r.year, page_count: r.page_count, sha256: r.sha256,
  dois: JSON.parse(r.dois), arxiv: JSON.parse(r.arxiv), isbns: JSON.parse(r.isbns), signals: JSON.parse(r.signals), zotero: r.zotero ? JSON.parse(r.zotero) : null,
});

export function candidates(db: DB): Candidate[] {
  return (db.prepare("SELECT * FROM calibre_candidates ORDER BY title COLLATE NOCASE").all() as CandidateRow[]).map(fromRow);
}

function candidate(s: Stores, uuid: string): Candidate {
  const r = s.db.prepare("SELECT * FROM calibre_candidates WHERE calibre_uuid = ? COLLATE NOCASE").get(uuid.trim()) as CandidateRow | undefined;
  if (!r) throw new ToolError(`${uuid} isn't on corpus-mcp's list of Calibre records that look like papers. calibre_worklist lists them.`);
  return fromRow(r);
}

interface IntakeRow { ident: string; status: string; title: string | null; item_key: string | null; doi: string | null; detail: string | null; updated_at: string }
const intakeRow = (s: Stores, uuid: string) => s.data.prepare("SELECT ident, status, title, item_key, doi, detail, updated_at FROM intake WHERE ident = ?").get(ident(uuid)) as IntakeRow | undefined;

function record(s: Stores, c: Candidate, row: { status: string; title?: string | null; item_key?: string | null; doi?: string | null; detail?: unknown }, by?: string): void {
  const t = now();
  s.data.prepare(`INSERT INTO intake (ident, input, status, title, doi, item_key, detail, updated_by, created_at, updated_at)
    VALUES (@ident, @input, @status, @title, @doi, @item_key, @detail, @by, @t, @t)
    ON CONFLICT (ident) DO UPDATE SET status = excluded.status, title = excluded.title, doi = COALESCE(excluded.doi, doi),
      item_key = COALESCE(excluded.item_key, item_key), detail = excluded.detail, updated_by = excluded.updated_by, updated_at = excluded.updated_at`).run({
    ident: ident(c.calibre_uuid), input: c.book_id || c.calibre_uuid, status: row.status, title: row.title ?? c.title, doi: row.doi ?? null, item_key: row.item_key ?? null,
    detail: row.detail === undefined ? null : JSON.stringify(row.detail), by: by ?? null, t,
  });
}

const ITEM_COLUMNS = "key, item_type, title, creators, year, venue, doi, citekey, pages, trashed";
const item = (s: Stores, key: string) => s.db.prepare(`SELECT ${ITEM_COLUMNS} FROM items WHERE key = ? AND trashed = 0`).get(key) as ItemRow | undefined;

/**
 * The Zotero paper this record is, as far as papers-mcp can tell: the one carrying its UUID in Extra, the one a
 * filing recorded, corpus-mcp's match, or the paper with its DOI. Undefined when none is in the library.
 */
function zoteroItem(s: Stores, c: Candidate): ItemRow | undefined {
  const byExtra = s.db.prepare(`SELECT ${ITEM_COLUMNS} FROM items WHERE trashed = 0 AND json_extract(data, '$.extra') LIKE ? ORDER BY key LIMIT 1`)
    .get(`%${EXTRA_LINE(c.calibre_uuid)}%`) as ItemRow | undefined;
  if (byExtra) return byExtra;
  const filed = intakeRow(s, c.calibre_uuid)?.item_key;
  if (filed && item(s, filed)) return item(s, filed);
  if (c.zotero && c.zotero.library === s.config.zotero.library && item(s, c.zotero.key)) return item(s, c.zotero.key);
  // By DOI only for the one it would be filed by, and only when the titles agree: a record can print another
  // work's DOI (one it cites, or a series), and that work being in Zotero doesn't make this record filed.
  const id = identifierOf(c);
  if (id?.kind !== "doi") return undefined;
  const doi = id.doi.toLowerCase();
  return (s.db.prepare(`SELECT ${ITEM_COLUMNS} FROM items WHERE trashed = 0 AND doi IS NOT NULL`).all() as ItemRow[])
    .find((r) => normalizeDoi(r.doi)?.toLowerCase() === doi && sameTitle(r.title, c.title));
}

const indexed = (s: Stores, key: string) => files(s, key).filter((f) => f.status === "indexed");
const storedPdfs = (s: Stores, key: string) => files(s, key);

/** The identifier to file a record by: a Calibre identifier or a DOI on its first pages, then an arXiv id there. A DOI only further on may be a reference's. */
export function identifierOf(c: Candidate): { kind: "doi"; doi: string } | { kind: "arxiv"; arxiv: string } | null {
  const early = (page: number | null) => page === null || page <= 3;
  const doi = c.dois.find((d) => early(d.page) && normalizeDoi(d.doi));
  if (doi) return { kind: "doi", doi: normalizeDoi(doi.doi)! };
  const arxiv = c.arxiv.find((a) => early(a.page));
  return arxiv ? { kind: "arxiv", arxiv: arxiv.id } : null;
}

const words = (t: string) => new Set(t.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 3));

/** Whether a looked-up record's title is the Calibre record's: most of the shorter title's longer words are in the other. */
export function sameTitle(a: string, b: string): boolean {
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return false;
  const [small, large] = x.size <= y.size ? [x, y] : [y, x];
  return [...small].filter((w) => large.has(w)).length / small.size >= 0.6;
}

/** Where a record stands now, from what papers-mcp knows, without looking anything up. */
export function stateOf(s: Stores, c: Candidate): { state: CalibreState; item?: ItemRow; row?: IntakeRow } {
  const row = intakeRow(s, c.calibre_uuid);
  if (row?.status === "returned") return { state: "returned", row };
  const found = zoteroItem(s, c);
  if (found && indexed(s, found.key).length) return { state: "filed", item: found, row };
  const send = row ? sendState(row) : null;
  if (send) return { state: send, item: found, row };
  if (row?.status === "prepared") return { state: "prepared", item: found, row };
  if (row?.status === "sent") return { state: "sent", item: found, row };
  if (row?.status === "confirm" || row?.status === "not_found") return { state: "confirm", item: found, row };
  if (found) return { state: storedPdfs(s, found.key).length ? "filed" : "attach", item: found, row };
  if (c.zotero && c.zotero.library === s.config.zotero.library) return { state: "in_zotero_not_paper", row };
  return { state: identifierOf(c) ? "add" : "match", row };
}

const attachCall = (s: Stores, c: Candidate, itemKey: string, csl: CslItem): Call =>
  ({ tool: "zotero_attach_file", arguments: { item_key: itemKey, url: fileUrl(s, c.calibre_uuid), filename: pdfFileName(csl) } });

/**
 * The three calls that file a record as a new item: add it with no PDF, attach the Calibre PDF, and mark it with
 * its UUID. zotero_batch_update's set_keys writes the "Calibre UUID: <uuid>" line and keeps the rest of Extra.
 */
function addCalls(s: Stores, c: Candidate, source: { source: string; source_type: string }, collection: string, csl: CslItem): Call[] {
  return [
    { tool: "zotero_add_item", arguments: { ...source, collections: [collection], create_missing_collections: true, if_exists: "file", attach_mode: "none" } },
    attachCall(s, c, ADDED_KEY, csl),
    { tool: "zotero_batch_update", arguments: { item_keys: [ADDED_KEY], set_keys: { [EXTRA_KEY]: c.calibre_uuid } } },
  ];
}

export interface CalibreFileArgs { calibre: string[]; doi?: string; return_as_book?: boolean; reason?: string; collection?: string }

/**
 * file_calibre_papers: the zotero-mcp calls that move a batch of Calibre records to Zotero, for an agent to make
 * once the owner approves. doi confirms the match for one record a person checked. return_as_book records the
 * records as books, which corpus-mcp keeps.
 */
export async function fileCalibrePapers(s: Stores, args: CalibreFileArgs, by?: string) {
  const collection = args.collection?.trim() || s.config.stagingCollection;
  const list = [...new Set(args.calibre.map((u) => u.trim()).filter(Boolean))];
  if (args.doi && list.length !== 1) throw new ToolError("doi confirms one record's match: pass a single Calibre UUID with it.");
  const results: Record<string, unknown>[] = [];
  const batches: { calibre_uuid: string; title: string; calls: Call[] }[] = [];
  const config = { contactEmail: s.config.contactEmail };
  for (const uuid of list) {
    const c = candidate(s, uuid);
    const base = { calibre_uuid: c.calibre_uuid, book_id: c.book_id, title: c.title };
    const now_ = stateOf(s, c);
    // A filing under way or done isn't returned (a stale tick on the page, or an agent's old list): it stays as it is.
    if (args.return_as_book) {
      if (["sending", "stalled", "sent", "filed"].includes(now_.state)) { results.push({ ...base, action: now_.state, note: "Not returned: its filing is under way or done." }); continue; }
      record(s, c, { status: "returned", detail: { reason: args.reason?.trim() || "book" } }, by);
      results.push({ ...base, action: "returned", note: "corpus-mcp keeps it as a book." });
      continue;
    }
    if (now_.state === "sending") { results.push({ ...base, action: "sending", note: "Being filed from the intake page now: nothing to prepare." }); continue; }
    if (now_.state === "stalled") { results.push({ ...base, action: "stalled", note: "Its send from the intake page was cut off mid-call, so Zotero may have it already. A person checks Zotero, then retries it or marks it sent on the intake page." }); continue; }
    if (now_.state === "filed") {
      results.push({ ...base, action: "filed", paper: now_.item!.key, note: "Already in Zotero with a PDF: nothing to file. corpus-mcp retires the Calibre copy once it's indexed here." });
      continue;
    }
    // Sent: its calls were made. It shows as filed once a refresh indexes its PDF; nothing is prepared again.
    if (now_.state === "sent") {
      results.push({ ...base, action: "sent", ...(now_.row?.item_key ? { paper: now_.row.item_key } : {}), note: "Sent to Zotero already: it shows as filed once a refresh indexes its PDF." });
      continue;
    }
    // Prepared already: the same calls again, not a second set, so a retry can't add the paper twice. doi redoes it.
    if (now_.state === "prepared" && (!args.doi || preparedCalls(now_.row?.detail ?? null).started)) {
      batches.push({ calibre_uuid: c.calibre_uuid, title: c.title, calls: preparedCalls(now_.row?.detail ?? null).calls });
      results.push({ ...base, action: "prepared", ...(now_.row?.item_key ? { paper: now_.row.item_key } : {}), note: "Prepared earlier: these are the same calls. Once they're made, the next refresh shows it as filed." });
      continue;
    }
    // Returned earlier and passed again without return_as_book: the owner wants it filed after all.
    if (now_.state === "returned") record(s, c, { status: "match" }, by);
    if (now_.state === "in_zotero_not_paper" && !args.doi) {
      results.push({ ...base, action: "in_zotero_not_paper", note: `corpus-mcp matches it to Zotero item ${c.zotero!.key}, which papers-mcp doesn't index (not a paper type). If it's a book, return it with return_as_book.` });
      continue;
    }
    if (now_.item && !args.doi) {
      const cite = citekeyForItem(s, now_.item);
      const attach = [attachCall(s, c, now_.item.key, cslOfItem(s, now_.item)), ...(cite ? [cite.call] : [])];
      record(s, c, { status: "prepared", item_key: now_.item.key, doi: normalizeDoi(now_.item.doi), detail: attach }, by);
      batches.push({ calibre_uuid: c.calibre_uuid, title: c.title, calls: attach });
      results.push({ ...base, action: "attach", paper: now_.item.key, citekey: now_.item.citekey ?? cite?.key ?? null, zotero_title: now_.item.title });
      continue;
    }
    // A new item: by the confirmed DOI, else by its own identifier, checked against its title.
    const id = args.doi ? { kind: "doi" as const, doi: normalizeDoi(args.doi) ?? args.doi } : identifierOf(c);
    let metadata: Metadata | null = null;
    try {
      if (id?.kind === "doi") metadata = await lookupDoi(id.doi, config);
      else if (id?.kind === "arxiv") metadata = (await lookupArxiv(id.arxiv, config))?.metadata ?? null;
    } catch (error) {
      if (!(error instanceof LookupError)) throw error;
      results.push({ ...base, action: "error", note: `The lookup failed (${error.message}); try again later.` });
      continue;
    }
    const confirmed = Boolean(args.doi);
    if (!metadata || (!confirmed && !sameTitle(metadata.title, c.title))) {
      let found: Metadata[] = [];
      try {
        found = await searchReference([c.title, ...c.authors.slice(0, 2), c.year ?? ""].join(" "), config);
      } catch (error) {
        if (!(error instanceof LookupError)) throw error;
      }
      const options = [...(metadata ? [metadata] : []), ...found.filter((f) => f.doi !== metadata?.doi)].slice(0, 5);
      record(s, c, { status: options.length ? "confirm" : "not_found", detail: options }, by);
      results.push({
        ...base, action: "confirm",
        note: metadata ? `Its ${id!.kind === "doi" ? `DOI ${id!.doi}` : `arXiv id ${(id as { arxiv: string }).arxiv}`} names "${metadata.title}", which doesn't look like this record. A person confirms the right one (pass its DOI as doi), or returns it as a book.`
          : id ? `No record for its ${id.kind}. A person confirms a match from the candidates (pass its DOI as doi), or returns it as a book.`
            : "It has no DOI or arXiv id on its first pages. A person confirms a match from the candidates (pass its DOI as doi), or returns it as a book.",
        candidates: options.map((o) => ({ doi: o.doi, title: o.title, authors: o.authors.slice(0, 3), year: o.year, venue: o.venue, item_type: o.item_type })),
      });
      continue;
    }
    if (!(PAPER_TYPES as readonly string[]).includes(metadata.item_type)) {
      results.push({ ...base, action: "book", note: `${metadata.source} has it as a ${metadata.item_type}, not a paper: return it as a book unless that's wrong.` });
      continue;
    }
    const source = metadata.doi ? { source: metadata.doi, source_type: "doi" } : { source: `https://arxiv.org/abs/${(id as { arxiv: string }).arxiv}`, source_type: "url" };
    const calls = addCalls(s, c, source, collection, cslOf(metadata, metadata.source));
    const cite = citekeyFor(s, metadata);
    if (cite) calls.push(cite.call);
    record(s, c, { status: "prepared", title: metadata.title, doi: metadata.doi, detail: calls }, by);
    batches.push({ calibre_uuid: c.calibre_uuid, title: c.title, calls });
    results.push({ ...base, action: "add", zotero_title: metadata.title, authors: metadata.authors.slice(0, 3), year: metadata.year, venue: metadata.venue, doi: metadata.doi, ...(cite ? { citekey: cite.key } : {}) });
  }
  return {
    collection, records: results, batch: batches,
    then: batches.length
      ? `Show the owner the batch; once approved, make each record's calls in order with zotero-mcp (the portal names them zotero_zotero_add_item, zotero_zotero_attach_file, zotero_zotero_batch_update, zotero_zotero_update_item). For a new item, put the key zotero_add_item returned in place of "${ADDED_KEY}"; if zotero_add_item says the item was already in the library, skip the calls marked when: "added" (they set the citekey papers-mcp minted, and an existing item keeps its own). Or the owner presses "File in Zotero" on the intake page, which makes them. zotero-mcp downloads each PDF from corpus-mcp. papers-mcp marks a record filed once its PDF is indexed (the refresh tool does it at once), and corpus-mcp then retires the Calibre copy.`
      : "Nothing to file in this batch.",
  };
}

/**
 * After each refresh: records whose Zotero item now has an indexed PDF are marked filed, with the item, so the
 * filed feed keeps them after corpus-mcp stops listing them. Returns how many were marked.
 */
export function reconcileCalibre(s: Stores): number {
  let marked = 0;
  for (const c of candidates(s.db)) {
    const st = stateOf(s, c);
    const row = st.row;
    if (st.state !== "filed" || !st.item || !indexed(s, st.item.key).length) continue;
    if (row?.status === "filed" && row.item_key === st.item.key) continue;
    record(s, c, { status: "filed", item_key: st.item.key, doi: normalizeDoi(st.item.doi), detail: { calibre_sha256: c.sha256 } });
    marked++;
  }
  return marked;
}

/** calibre_worklist: corpus-mcp's candidates, by where each stands, and when they were last copied. */
export function calibreWorklist(s: Stores, args: { state?: CalibreState; limit?: number } = {}) {
  const limit = args.limit ?? 50;
  const rows = candidates(s.db).map((c) => {
    const st = stateOf(s, c);
    const id = identifierOf(c);
    return {
      calibre_uuid: c.calibre_uuid, book_id: c.book_id, title: c.title, authors: c.authors.slice(0, 3), year: c.year, pages: c.page_count, state: st.state,
      identifier: id ? (id.kind === "doi" ? `doi:${id.doi}` : `arXiv:${id.arxiv}`) : null, signals: c.signals,
      ...(c.dois.some((d) => d.page !== null && d.page > 3) && !id ? { late_dois: c.dois.map((d) => d.doi) } : {}),
      ...(st.item ? { paper: st.item.key, citekey: st.item.citekey } : {}),
      ...(st.state === "confirm" && st.row?.detail ? { candidates: (JSON.parse(st.row.detail) as Metadata[]).slice(0, 6).map((m) => ({ doi: m.doi, title: m.title, year: m.year, authors: m.authors.slice(0, 2), venue: m.venue })) } : {}),
      ...(["prepared", "sending", "stalled", "sent"].includes(st.state) && st.row ? { filing: filingOf(st.row) } : {}),
    };
  });
  const counts: Record<string, number> = {};
  for (const r of rows) counts[r.state] = (counts[r.state] ?? 0) + 1;
  const returned = (s.data.prepare("SELECT COUNT(*) FROM intake WHERE ident LIKE 'calibre:%' AND status = 'returned'").pluck().get() as number);
  return {
    source: s.config.corpusUrl ? `${s.config.corpusUrl}/api/papers/candidates` : "off (PAPERS_CORPUS_URL)",
    synced_at: getMeta(s.db, "calibre_synced_at") ?? null, error: getMeta(s.db, "calibre_error") ?? null,
    total: rows.length, counts, returned,
    records: (args.state ? rows.filter((r) => r.state === args.state) : rows).slice(0, limit),
    next: "file_calibre_papers with a batch of calibre_uuids prepares the zotero-mcp calls (attach, add) for the owner to approve; with doi it confirms one record's match; with return_as_book it keeps records as books in corpus-mcp.",
  };
}

/** GET /api/papers/filed: corpus-mcp's list of records filed and indexed here, and of those returned as books, with an ETag. */
export function filedFeed(s: Stores): { body: string; etag: string } {
  const rows = s.data.prepare("SELECT ident, status, item_key, detail, updated_at FROM intake WHERE ident LIKE 'calibre:%' AND status IN ('filed', 'returned') ORDER BY ident")
    .all() as { ident: string; status: string; item_key: string | null; detail: string | null; updated_at: string }[];
  const filed: Record<string, unknown>[] = [];
  const returned: Record<string, unknown>[] = [];
  for (const r of rows) {
    const uuid = r.ident.slice("calibre:".length);
    const detail = r.detail ? JSON.parse(r.detail) as { calibre_sha256?: string | null; reason?: string } : {};
    if (r.status === "returned") {
      returned.push({ calibre_uuid: uuid, reason: detail.reason ?? "book", decided_at: r.updated_at });
      continue;
    }
    if (!r.item_key) continue;
    const pdfs = s.db.prepare(`SELECT f.attachment_key, f.sha256, f.indexed_at FROM files f JOIN attachments a ON a.key = f.attachment_key
      JOIN items i ON i.key = a.parent_key WHERE a.parent_key = ? AND a.trashed = 0 AND i.trashed = 0 AND f.status = 'indexed' ORDER BY a.date_added, a.key`)
      .all(r.item_key) as { attachment_key: string; sha256: string | null; indexed_at: string }[];
    // A paper whose PDF has since gone isn't listed until it has one again.
    if (!pdfs.length) continue;
    const pdf = pdfs.find((p) => p.sha256 && p.sha256 === detail.calibre_sha256) ?? pdfs[0];
    filed.push({
      calibre_uuid: uuid, zotero: { library: s.config.zotero.library, key: r.item_key }, attachment: pdf.attachment_key,
      sha256: pdf.sha256, calibre_sha256: detail.calibre_sha256 ?? null, indexed_at: pdf.indexed_at,
    });
  }
  const body = JSON.stringify({ version: 1, filed, returned });
  return { body, etag: `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"` };
}
