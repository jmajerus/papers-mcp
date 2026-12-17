import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";

/**
 * Two stores (PLAN.md, Decisions: Index):
 * - the index (PAPERS_DB): Zotero's paper items and their PDF attachments, as synced (src/zotero.ts); each
 *   file's state (src/indexer.ts); and its pages, outline, and search passages. Deleting it loses nothing:
 *   the next refresh rebuilds it from Zotero and the WebDAV files.
 * - data.db (PAPERS_DATA_DB): pinned page labels, which a person or agent checked against the printed page, the
 *   intake queue's decisions, and quote-mcp's anchors with their numbered changes (src/anchors.ts). It can't be
 *   rebuilt, so it is what the backup keeps.
 */

export type DB = Database.Database;

/** Zotero item types papers-mcp indexes (PLAN.md, Decisions: Scope). Books stay with corpus-mcp; manuscript is left out, so the owner's own unpublished work stays out. */
export const PAPER_TYPES = ["journalArticle", "conferencePaper", "report", "preprint", "thesis", "bookSection"] as const;

export const INDEX_SCHEMA = 8;
export const DATA_SCHEMA = 5;

const INDEX = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- Paper items, trashed ones included (trashed = 1) so a restore needs no full sync.
CREATE TABLE IF NOT EXISTS items (
  key TEXT PRIMARY KEY, version INTEGER NOT NULL, item_type TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
  creators TEXT NOT NULL DEFAULT '[]', year INTEGER, venue TEXT, doi TEXT, citekey TEXT COLLATE NOCASE,
  pages TEXT, trashed INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS items_citekey ON items (citekey);

-- Every attachment in the library; only stored PDFs under a paper item are indexed.
CREATE TABLE IF NOT EXISTS attachments (
  key TEXT PRIMARY KEY, version INTEGER NOT NULL, parent_key TEXT, filename TEXT, content_type TEXT, link_mode TEXT,
  md5 TEXT, mtime INTEGER, trashed INTEGER NOT NULL DEFAULT 0, date_added TEXT
);
CREATE INDEX IF NOT EXISTS attachments_parent ON attachments (parent_key);

-- One row per PDF attachment papers-mcp has tried to index.
-- status: indexed, no_text (no text layer: a scan), missing (not on the WebDAV server), failed.
CREATE TABLE IF NOT EXISTS files (
  attachment_key TEXT PRIMARY KEY, md5 TEXT, status TEXT NOT NULL, error TEXT, bytes INTEGER,
  extractor_version INTEGER, page_count INTEGER,
  -- Where page_label comes from: pinned, pdf, inferred, zotero_pages, file (file positions), or unpaginated (no printed pages:
  -- pinned so, or made by a converter). numbering is the decision's evidence, as get_paper_outline reports it.
  label_source TEXT, numbering TEXT, quality TEXT, checked_at TEXT NOT NULL, indexed_at TEXT,
  -- The indexed file's SHA-256, which anchors name it by (Zotero's md5 says when it changed).
  sha256 TEXT,
  -- The PDF's Producer and Creator (what made it), which unpaginated detection reads; pdf_metadata_read is 1 once
  -- they were read, since a PDF may name neither.
  pdf_producer TEXT, pdf_creator TEXT, pdf_metadata_read INTEGER
);

CREATE TABLE IF NOT EXISTS pages (
  attachment_key TEXT NOT NULL, page_index INTEGER NOT NULL, label TEXT, pdf_label TEXT, section TEXT,
  margins TEXT, text TEXT NOT NULL, PRIMARY KEY (attachment_key, page_index)
);
CREATE TABLE IF NOT EXISTS outline (
  attachment_key TEXT NOT NULL, ord INTEGER NOT NULL, level INTEGER NOT NULL, title TEXT NOT NULL, path TEXT NOT NULL,
  start_page INTEGER, PRIMARY KEY (attachment_key, ord)
);
CREATE VIRTUAL TABLE IF NOT EXISTS passages USING fts5(
  text, attachment_key UNINDEXED, page_index UNINDEXED, tokenize = 'porter unicode61 remove_diacritics 2'
);

-- Whether a DOI has a free copy, as last checked (src/lookup.ts). available: 1, 0, or NULL when no service knew the DOI.
CREATE TABLE IF NOT EXISTS open_access (
  doi TEXT PRIMARY KEY COLLATE NOCASE, available INTEGER, pdf_url TEXT, landing_url TEXT, status TEXT, license TEXT, version TEXT,
  source TEXT, checked_at TEXT NOT NULL
);

-- corpus-mcp's Calibre records that look like papers (src/calibre.ts), as last copied; JSON lists as text.
CREATE TABLE IF NOT EXISTS calibre_candidates (
  calibre_uuid TEXT PRIMARY KEY COLLATE NOCASE, book_id TEXT, title TEXT NOT NULL DEFAULT '', authors TEXT NOT NULL DEFAULT '[]', year INTEGER,
  page_count INTEGER, sha256 TEXT, dois TEXT NOT NULL DEFAULT '[]', arxiv TEXT NOT NULL DEFAULT '[]', isbns TEXT NOT NULL DEFAULT '[]',
  signals TEXT NOT NULL DEFAULT '[]', zotero TEXT
);

-- The PDFs in the upload-paper folder (src/uploads.ts), as last scanned: path is relative to the folder. sha256 is
-- unread:<path> for a file that couldn't be read (error says why). dois and arxiv are [{ doi | id, page }].
CREATE TABLE IF NOT EXISTS upload_files (
  path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime INTEGER NOT NULL, sha256 TEXT NOT NULL, page_count INTEGER, title TEXT,
  dois TEXT NOT NULL DEFAULT '[]', arxiv TEXT NOT NULL DEFAULT '[]', first_page TEXT, error TEXT, scanned_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS upload_files_sha ON upload_files (sha256);

-- The library's collections, for the papers list's filter; empty when the Zotero API in use doesn't serve them.
CREATE TABLE IF NOT EXISTS collections (key TEXT PRIMARY KEY, name TEXT NOT NULL, parent_key TEXT);

-- Each refresh (src/refresh.ts), for the admin's sync log: why it ran, how long it took, what it did, its errors.
-- The last 500 are kept. log is the run's own lines.
CREATE TABLE IF NOT EXISTS refresh_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, trigger TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT NOT NULL, ms INTEGER NOT NULL,
  fetched INTEGER, removed INTEGER, indexed INTEGER, failed INTEGER, error TEXT, log TEXT NOT NULL
);
`;

const DATA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- Citekeys papers-mcp minted or the owner wrote (src/citekeys.ts), held until the index has them, so no key is given
-- twice in the meantime: item_key is the item it is for, null for one not yet added.
CREATE TABLE IF NOT EXISTS citekey_reservations (citekey TEXT PRIMARY KEY COLLATE NOCASE, item_key TEXT, reserved_at TEXT NOT NULL);
-- A printed numbering someone checked: ranges of { file_page, page_label }, for the file with this md5; or, with
-- unpaginated = 1 and ranges '[]', that the file has no printed pages to cite.
CREATE TABLE IF NOT EXISTS label_pins (
  attachment_key TEXT PRIMARY KEY, md5 TEXT, ranges TEXT NOT NULL, pinned_by TEXT, pinned_at TEXT NOT NULL,
  unpaginated INTEGER NOT NULL DEFAULT 0
);
-- The intake queue's decisions (src/intake.ts), one row per paper: ident is doi:<doi>, arxiv:<id>, pmid:<id>,
-- zotero:<item key>, ref:<pasted reference>, upload:<sha256> (src/uploads.ts), or calibre:<Calibre UUID> (src/calibre.ts; also returned, a record kept as a
-- book). status: prepared (filing calls handed to an agent), confirm (a
-- reference with candidates for a person to choose from), not_found, skipped, or filed (in Zotero with a PDF).
CREATE TABLE IF NOT EXISTS intake (
  ident TEXT PRIMARY KEY, input TEXT NOT NULL, status TEXT NOT NULL, title TEXT, doi TEXT, item_key TEXT, detail TEXT,
  updated_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
-- Where a quote-mcp quote is in a paper's PDF (src/anchors.ts): pages are 0-based indices into the stored pages,
-- offsets into each page's text. status: verified, or orphaned (its words aren't in the file any more).
-- label_source is the file's (files.label_source) when the anchor was placed; page_label is null unless it is printed numbering.
CREATE TABLE IF NOT EXISTS anchors (
  quote_id INTEGER PRIMARY KEY, library TEXT NOT NULL, item_key TEXT NOT NULL, attachment_key TEXT NOT NULL, sha256 TEXT,
  start_page INTEGER NOT NULL, start_offset INTEGER NOT NULL, end_page INTEGER NOT NULL, end_offset INTEGER NOT NULL,
  page_label TEXT, end_page_label TEXT, section TEXT, prefix TEXT NOT NULL, suffix TEXT NOT NULL, text TEXT NOT NULL, reading TEXT,
  status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, label_source TEXT
);
CREATE INDEX IF NOT EXISTS anchors_item ON anchors (item_key);
-- Every change to an anchor, numbered, for quote-mcp to follow (GET /api/anchors/changes).
-- kind: stored, replaced, reanchored, orphaned, found, deleted.
CREATE TABLE IF NOT EXISTS anchor_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, quote_id INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT, anchor TEXT, at TEXT NOT NULL
);
`;

/** Columns added to tables an older schema made, which CREATE TABLE IF NOT EXISTS leaves as they were. */
const ADDED: Record<string, [table: string, column: string, type: string][]> = {
  index: [["files", "sha256", "TEXT"], ["files", "pdf_producer", "TEXT"], ["files", "pdf_creator", "TEXT"], ["files", "pdf_metadata_read", "INTEGER"]],
  data: [["label_pins", "unpaginated", "INTEGER NOT NULL DEFAULT 0"], ["anchors", "label_source", "TEXT"]],
};

function open(path: string, schema: string, version: number, added: [string, string, string][] = []): DB {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  const found = Number(db.pragma("user_version", { simple: true }));
  if (found > version) throw new Error(`${path} has schema ${found}; this build knows ${version}.`);
  for (const [table, column, type] of added) {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    const has = exists && (db.prepare(`SELECT name FROM pragma_table_info('${table}')`).pluck().all() as string[]).includes(column);
    if (exists && !has) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  db.exec(schema);
  db.pragma(`user_version = ${version}`);
  return db;
}

export const openIndex = (path: string): DB => open(path, INDEX, INDEX_SCHEMA, ADDED.index);
export const openData = (path: string): DB => open(path, DATA, DATA_SCHEMA, ADDED.data);

export function getMeta(db: DB, key: string): string | undefined {
  return db.prepare("SELECT value FROM meta WHERE key = ?").pluck().get(key) as string | undefined;
}

export function setMeta(db: DB, key: string, value: string | null): void {
  if (value === null) db.prepare("DELETE FROM meta WHERE key = ?").run(key);
  else db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
}

export const now = () => new Date().toISOString();
