import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import type { PublicConfig } from "../config.js";
import type { Stores } from "../papers.js";

/**
 * The public catalogue's snapshot: the one place that decides what's public (PLAN.md, Pages). It copies a
 * paper's bibliographic details, and nothing else, into a separate database (PAPERS_PUBLIC_DB); the public
 * pages read only that file, so they can't show a paper's text, its pages, its PDF, or whether one is held.
 * Papers tagged with an excluded tag (PAPERS_EXCLUDE_TAGS, by default "private") are left out.
 *
 * Other public sites (PAPERS_SITE_LINKS) are linked the way corpus-mcp and quote-mcp link: each publishes
 * /site.json and a key list, and a paper links to a page there that has the same Zotero item or citekey.
 */

export const SNAPSHOT_VERSION = 1;

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE papers (
  key TEXT PRIMARY KEY, citekey TEXT, item_type TEXT NOT NULL, title TEXT NOT NULL, authors TEXT NOT NULL, year INTEGER,
  venue TEXT, volume TEXT, issue TEXT, pages TEXT, doi TEXT, added TEXT, sort TEXT NOT NULL
);
CREATE TABLE sites (url TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, fetched_at TEXT NOT NULL, keys TEXT NOT NULL);
CREATE TABLE links (paper_key TEXT NOT NULL, site_url TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (paper_key, site_url));
`;

/** Another public site, as its site.json and key list describe it. */
export interface LinkedSite {
  url: string; name: string; kind: string; fetched_at: string;
  keys: { citekeys: Record<string, string>; zotero_keys: Record<string, string> };
}

interface Source { key: string; citekey: string | null; item_type: string; title: string; creators: string; year: number | null; venue: string | null; doi: string | null; pages: string | null; data: string }

/** The rows the catalogue publishes, in order. Bibliographic fields only. */
export function publicPapers(s: Stores, excludeTags: string[]) {
  const excluded = new Set(excludeTags.map((t) => t.toLowerCase()));
  const rows = s.db.prepare("SELECT key, citekey, item_type, title, creators, year, venue, doi, pages, data FROM items WHERE trashed = 0").all() as Source[];
  return rows.flatMap((r) => {
    const d = JSON.parse(r.data) as { tags?: { tag: string }[]; volume?: string; issue?: string; dateAdded?: string };
    if (d.tags?.some((t) => excluded.has(t.tag.toLowerCase()))) return [];
    const creators = JSON.parse(r.creators) as { type: string; name: string }[];
    const authors = (creators.some((c) => c.type === "author") ? creators.filter((c) => c.type === "author") : creators).map((c) => c.name);
    return [{
      key: r.key, citekey: r.citekey, item_type: r.item_type, title: r.title || "(untitled)", authors: JSON.stringify(authors), year: r.year, venue: r.venue,
      volume: d.volume?.trim() || null, issue: d.issue?.trim() || null, pages: r.pages, doi: r.doi, added: d.dateAdded ?? null,
      sort: `${(authors[0] ?? "").toLowerCase()}\u0000${r.year ?? ""}\u0000${(r.title ?? "").toLowerCase()}`,
    }];
  }).sort((a, b) => (a.sort < b.sort ? -1 : a.sort > b.sort ? 1 : 0));
}

const own = (map: Record<string, string>, k: string) => (Object.hasOwn(map, k) ? map[k] : undefined);

/**
 * Writes the snapshot to `p.file` (through a temporary file, so the pages never see half of one), unless the
 * catalogue is unchanged. Returns whether it changed and how many papers it holds.
 */
export function buildSnapshot(s: Stores, p: PublicConfig, sites: LinkedSite[]): { changed: boolean; papers: number } {
  const papers = publicPapers(s, p.excludeTags);
  const library = s.config.zotero.library;
  const links: { paper_key: string; site_url: string; path: string }[] = [];
  for (const site of sites) {
    for (const paper of papers) {
      const path = own(site.keys.zotero_keys, `${library}/${paper.key}`) ?? (paper.citekey ? own(site.keys.citekeys, paper.citekey) : undefined);
      if (path) links.push({ paper_key: paper.key, site_url: site.url, path });
    }
  }
  const meta: Record<string, string> = {
    version: String(SNAPSHOT_VERSION), title: p.title, url: p.url, library, holdings: p.holdings ?? "",
  };
  const siteRows = sites.map((x) => ({ url: x.url, name: x.name, kind: x.kind, keys: JSON.stringify(x.keys) }));
  // fetched_at changes every time, so it stays out of the hash.
  const hash = createHash("sha256").update(JSON.stringify([meta, papers, siteRows, links])).digest("hex");
  if (existsSync(p.file)) {
    try {
      const old = new Database(p.file, { readonly: true });
      const was = old.prepare("SELECT value FROM meta WHERE key = 'hash'").pluck().get();
      old.close();
      if (was === hash) return { changed: false, papers: papers.length };
    } catch { /* Unreadable: rebuild it. */ }
  }
  mkdirSync(dirname(p.file), { recursive: true });
  const tmp = `${p.file}.tmp`;
  rmSync(tmp, { force: true });
  const db = new Database(tmp);
  db.exec(SCHEMA);
  db.transaction(() => {
    const m = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
    for (const [k, v] of Object.entries({ ...meta, hash, built_at: new Date().toISOString() })) m.run(k, v);
    const ins = db.prepare(`INSERT INTO papers (key, citekey, item_type, title, authors, year, venue, volume, issue, pages, doi, added, sort)
      VALUES (@key, @citekey, @item_type, @title, @authors, @year, @venue, @volume, @issue, @pages, @doi, @added, @sort)`);
    for (const r of papers) ins.run(r);
    const site = db.prepare("INSERT INTO sites (url, name, kind, fetched_at, keys) VALUES (?, ?, ?, ?, ?)");
    for (const x of sites) site.run(x.url, x.name, x.kind, x.fetched_at, JSON.stringify(x.keys));
    const link = db.prepare("INSERT INTO links (paper_key, site_url, path) VALUES (?, ?, ?)");
    for (const l of links) link.run(l.paper_key, l.site_url, l.path);
  })();
  db.close();
  renameSync(tmp, p.file);
  return { changed: true, papers: papers.length };
}

/** The linked sites as the snapshot at `file` last had them, to keep when a site can't be reached. */
function previousSites(file: string): Map<string, LinkedSite> {
  const out = new Map<string, LinkedSite>();
  if (!existsSync(file)) return out;
  try {
    const db = new Database(file, { readonly: true });
    for (const r of db.prepare("SELECT url, name, kind, fetched_at, keys FROM sites").all() as (Omit<LinkedSite, "keys"> & { keys: string })[]) {
      out.set(r.url, { ...r, keys: JSON.parse(r.keys) });
    }
    db.close();
  } catch { /* No usable snapshot. */ }
  return out;
}

/**
 * A path on the linked site itself: it starts with one slash, has no backslash (which URL parsing reads as a
 * slash, so /\\host/x would leave the site), and resolves to the same origin.
 */
export function sitePath(p: unknown): p is string {
  if (typeof p !== "string" || !p.startsWith("/") || p.startsWith("//") || p.includes("\\") || /[\u0000-\u001f]/.test(p)) return false;
  try {
    return new URL(p, "https://site.invalid/").origin === "https://site.invalid";
  } catch {
    return false;
  }
}

const keyMap = (v: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (v && typeof v === "object") for (const [k, p] of Object.entries(v)) if (sitePath(p)) out[k] = p;
  return out;
};

const MAX_REDIRECTS = 3;

/**
 * Fetches each linked site's site.json and key list. A site that can't be reached, or answers with something
 * that isn't version 1, keeps what the last snapshot had for it, or is left out. Every request stays on the
 * site's own origin, redirects included, so a linked site can't point this server at another host on the LAN.
 */
export async function fetchSites(urls: string[], file: string): Promise<{ sites: LinkedSite[]; errors: string[] }> {
  const previous = previousSites(file);
  const sites: LinkedSite[] = [];
  const errors: string[] = [];
  for (const raw of urls) {
    const url = raw.replace(/\/+$/, "");
    try {
      const base = new URL(`${url}/`);
      if (base.protocol !== "https:" && base.protocol !== "http:") throw new Error("not an http(s) URL");
      const get = async (path: string) => {
        let target = new URL(path, base);
        for (let hops = 0; ; hops++) {
          if (target.origin !== base.origin) throw new Error(`${path}: leads off the site, to ${target.origin}`);
          const res = await fetch(target, { signal: AbortSignal.timeout(15_000), headers: { accept: "application/json" }, redirect: "manual" });
          const location = res.headers.get("location");
          if (res.status >= 300 && res.status < 400 && location && hops < MAX_REDIRECTS) {
            await res.body?.cancel();
            target = new URL(location, target);
            continue;
          }
          if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
          return (await res.json()) as Record<string, unknown>;
        }
      };
      const site = await get("site.json");
      const keysPath = site.citekeys;
      if (site.version !== 1 || typeof site.name !== "string" || !sitePath(keysPath)) {
        throw new Error("site.json isn't version 1");
      }
      const keys = await get(keysPath.slice(1));
      sites.push({
        url, name: site.name, kind: typeof site.kind === "string" ? site.kind : "site", fetched_at: new Date().toISOString(),
        keys: { citekeys: keyMap(keys.citekeys), zotero_keys: keyMap(keys.zotero_keys) },
      });
    } catch (error) {
      errors.push(`${url}: ${(error as Error).message}`);
      const kept = previous.get(url);
      if (kept) sites.push(kept);
    }
  }
  return { sites, errors };
}

/** Fetches the linked sites, then builds the snapshot: what the refresh runs when the catalogue is on. */
export async function publishSnapshot(s: Stores, p: PublicConfig, log: (line: string) => void = () => {}) {
  const { sites, errors } = await fetchSites(p.links, p.file);
  for (const e of errors) log(`Linked site not refreshed: ${e}\n`);
  return buildSnapshot(s, p, sites);
}
