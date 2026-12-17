import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXTRACTOR_VERSION, type LabelPage, type LabelRange, chunkPage, readPdfMetadata, sectionPaths, textQuality } from "@jmajerus/pdf-text";
import type { Config } from "./config.js";
import { type DB, getMeta, now, setMeta } from "./db.js";
import { LABEL_RULES, type LabelPin, type ProducerInfo, decideLabels, numberingOf } from "./labels.js";
import { extractPdf } from "./pdf.js";
import { FileMissing, type WebDavConfig, fetchAttachment, md5 } from "./webdav.js";
import { type PaperPdf, paperPdfs } from "./zotero.js";

/**
 * Indexes each paper's PDF whose file is new or changed (by Zotero's md5), or was read by an older
 * extractor: fetched from WebDAV, kept in PAPERS_FILES for render_page, extracted in a worker thread, and
 * written as pages, outline, and search passages. A file the server doesn't have yet is retried on every
 * refresh; one that failed, when it changes or a day has passed.
 */

const RETRY_FAILED_MS = 24 * 3600_000;
/** Below this many letters a page counts as having no text: a scan without a text layer. */
const MIN_TEXT = 200;

export interface IndexResult { indexed: number; missing: number; failed: number; removed: number; errors: string[] }

interface FileRow { attachment_key: string; md5: string | null; status: string; extractor_version: number | null; checked_at: string }

export const filePath = (filesDir: string, key: string) => join(filesDir, `${key}.pdf`);

export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function pending(row: FileRow | undefined, pdf: PaperPdf): boolean {
  if (!row) return true;
  if (row.md5 !== pdf.md5) return true;
  if (row.status === "missing") return true;
  if (row.status === "failed") return Date.now() - Date.parse(row.checked_at) > RETRY_FAILED_MS;
  return row.extractor_version !== EXTRACTOR_VERSION;
}

export function pinFor(data: DB, key: string, fileMd5: string | null, { legacy = false } = {}): LabelPin | null {
  // legacy: a data.db from before schema 5, read without migrating it (the dry run), has no unpaginated pins.
  const pin = data.prepare(`SELECT md5, ranges, ${legacy ? "0 AS unpaginated" : "unpaginated"} FROM label_pins WHERE attachment_key = ?`).get(key) as { md5: string | null; ranges: string; unpaginated: number } | undefined;
  // A pin was checked against one file; a replaced file needs checking again.
  if (!pin || (pin.md5 && fileMd5 && pin.md5 !== fileMd5)) return null;
  return pin.unpaginated ? "unpaginated" : JSON.parse(pin.ranges) as LabelRange[];
}

/** Drops what an attachment left in the index. */
function forget(db: DB, key: string): void {
  db.prepare("DELETE FROM pages WHERE attachment_key = ?").run(key);
  db.prepare("DELETE FROM outline WHERE attachment_key = ?").run(key);
  db.prepare("DELETE FROM passages WHERE attachment_key = ?").run(key);
}

async function readFile(config: Config, webdav: WebDavConfig, pdf: PaperPdf): Promise<Uint8Array> {
  const path = filePath(config.filesDir, pdf.key);
  if (existsSync(path)) {
    const cached = new Uint8Array(readFileSync(path));
    if (!pdf.md5 || md5(cached) === pdf.md5) return cached;
  }
  const data = await fetchAttachment(webdav, pdf.key, pdf.filename);
  mkdirSync(config.filesDir, { recursive: true });
  writeFileSync(path, data);
  return data;
}

async function indexOne(db: DB, data: DB, config: Config, webdav: WebDavConfig, pdf: PaperPdf): Promise<"indexed" | "no_text"> {
  const bytes = await readFile(config, webdav, pdf);
  const doc = await extractPdf(bytes);
  const sections = sectionPaths(doc.outline, doc.pages.length);
  const labelPages: LabelPage[] = doc.pages.map((p) => ({ page_index: p.index, label: p.label, text: p.paragraphs.join("\n\n"), margins: p.margins }));
  const zoteroPages = db.prepare("SELECT pages FROM items WHERE key = ?").pluck().get(pdf.parent_key) as string | null;
  const fileMd5 = pdf.md5 ?? md5(bytes);
  const metadata: ProducerInfo = doc.metadata ?? { producer: null, creator: null };
  const decision = decideLabels(labelPages, { zoteroPages, pin: pinFor(data, pdf.key, fileMd5), metadata });
  const letters = labelPages.reduce((n, p) => n + p.text.replace(/\s/g, "").length, 0);
  const status = letters < MIN_TEXT * Math.max(1, Math.min(doc.pages.length, 3)) ? "no_text" : "indexed";

  const page = db.prepare("INSERT INTO pages (attachment_key, page_index, label, pdf_label, section, margins, text) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const outline = db.prepare("INSERT INTO outline (attachment_key, ord, level, title, path, start_page) VALUES (?, ?, ?, ?, ?, ?)");
  const passage = db.prepare("INSERT INTO passages (text, attachment_key, page_index) VALUES (?, ?, ?)");
  db.transaction(() => {
    forget(db, pdf.key);
    for (const [i, p] of doc.pages.entries()) {
      page.run(pdf.key, p.index, decision.labels[i] ?? null, p.label, sections[i], p.margins?.length ? JSON.stringify(p.margins) : null, labelPages[i].text);
      for (const text of chunkPage(p.paragraphs)) passage.run(text, pdf.key, p.index);
    }
    for (const o of doc.outline) outline.run(pdf.key, o.ord, o.level, o.title, o.path, o.startPage);
    db.prepare(`INSERT OR REPLACE INTO files (attachment_key, md5, status, error, bytes, extractor_version, page_count, label_source, numbering, quality, checked_at, indexed_at, sha256,
        pdf_producer, pdf_creator, pdf_metadata_read)
      VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`).run(
      pdf.key, pdf.md5, status, bytes.length, EXTRACTOR_VERSION, doc.pages.length, decision.source, numberingOf(decision),
      JSON.stringify(textQuality(labelPages)), now(), now(), sha256(bytes), metadata.producer, metadata.creator);
  })();
  return status;
}

function recordProblem(db: DB, pdf: PaperPdf, status: "missing" | "failed", error: string): void {
  db.transaction(() => {
    forget(db, pdf.key);
    db.prepare(`INSERT INTO files (attachment_key, md5, status, error, checked_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (attachment_key) DO UPDATE SET md5 = excluded.md5, status = excluded.status, error = excluded.error, checked_at = excluded.checked_at,
        page_count = NULL, label_source = NULL, numbering = NULL, quality = NULL, indexed_at = NULL, sha256 = NULL,
        pdf_producer = NULL, pdf_creator = NULL, pdf_metadata_read = NULL`).run(pdf.key, pdf.md5, status, error, now());
  })();
}

export async function indexPapers(db: DB, data: DB, config: Config, log: (text: string) => void = () => {}): Promise<IndexResult> {
  const result: IndexResult = { indexed: 0, missing: 0, failed: 0, removed: 0, errors: [] };
  const pdfs = paperPdfs(db);
  const wanted = new Set(pdfs.map((p) => p.key));
  // Files whose attachment left the library, or the papers: trashed, deleted, or moved under a book.
  for (const key of db.prepare("SELECT attachment_key FROM files").pluck().all() as string[]) {
    if (wanted.has(key)) continue;
    db.transaction(() => {
      forget(db, key);
      db.prepare("DELETE FROM files WHERE attachment_key = ?").run(key);
    })();
    rmSync(filePath(config.filesDir, key), { force: true });
    result.removed++;
  }
  // Files indexed before their SHA-256 was kept: from the copy kept for render_page, which is the file indexed.
  for (const key of db.prepare("SELECT attachment_key FROM files WHERE page_count IS NOT NULL AND sha256 IS NULL").pluck().all() as string[]) {
    const path = filePath(config.filesDir, key);
    if (existsSync(path)) db.prepare("UPDATE files SET sha256 = ? WHERE attachment_key = ?").run(sha256(new Uint8Array(readFileSync(path))), key);
  }
  try {
    readMetadata(db, config, log);
    relabelAll(db, data, log);
  } catch (error) {
    result.errors.push(`Page labels: ${(error as Error).message}`);
  }
  if (!config.webdav) {
    if (pdfs.length) result.errors.push("PAPERS_WEBDAV_URL, PAPERS_WEBDAV_USERNAME, and PAPERS_WEBDAV_PASSWORD are not all set, so no file can be read.");
    return result;
  }
  const rows = new Map((db.prepare("SELECT attachment_key, md5, status, extractor_version, checked_at FROM files").all() as FileRow[]).map((r) => [r.attachment_key, r]));
  for (const pdf of pdfs) {
    if (!pending(rows.get(pdf.key), pdf)) continue;
    try {
      const status = await indexOne(db, data, config, config.webdav, pdf);
      result.indexed++;
      log(`${pdf.key}: ${status}\n`);
    } catch (error) {
      const missing = error instanceof FileMissing;
      recordProblem(db, pdf, missing ? "missing" : "failed", (error as Error).message);
      if (missing) result.missing++;
      else {
        result.failed++;
        result.errors.push(`${pdf.key}: ${(error as Error).message}`);
      }
    }
  }
  return result;
}

/**
 * Files indexed before their Producer and Creator were kept: read from the copy kept for render_page, which is the
 * file indexed, and their labels decided again with them. A file without a kept copy waits for its next index.
 */
function readMetadata(db: DB, config: Config, log: (text: string) => void): void {
  const keys = db.prepare("SELECT attachment_key FROM files WHERE page_count IS NOT NULL AND pdf_metadata_read IS NULL").pluck().all() as string[];
  const set = db.prepare("UPDATE files SET pdf_producer = ?, pdf_creator = ?, pdf_metadata_read = 1 WHERE attachment_key = ?");
  let read = 0;
  for (const key of keys) {
    const path = filePath(config.filesDir, key);
    if (!existsSync(path)) continue;
    const info = readPdfMetadata(new Uint8Array(readFileSync(path)));
    set.run(info.producer, info.creator, key);
    read++;
  }
  // The rules haven't changed, but these files' decisions lacked their maker.
  if (read) {
    setMeta(db, "label_rules", null);
    log(`Read the maker of ${read} PDF(s) indexed before it was kept.\n`);
  }
}

/** Every indexed PDF's labels decided again, when the rules (LABEL_RULES) differ from those they were decided by. */
function relabelAll(db: DB, data: DB, log: (text: string) => void): void {
  if (getMeta(db, "label_rules") === LABEL_RULES) return;
  const keys = db.prepare("SELECT attachment_key FROM files WHERE page_count IS NOT NULL").pluck().all() as string[];
  const moved: string[] = [];
  for (const key of keys) {
    const before = db.prepare("SELECT label_source FROM files WHERE attachment_key = ?").pluck().get(key) as string | null;
    const after = relabel(db, data, key);
    if (after !== before) moved.push(`${key} ${before} → ${after}`);
  }
  setMeta(db, "label_rules", LABEL_RULES);
  log(`Page labels decided again by ${LABEL_RULES} for ${keys.length} PDF(s)${moved.length ? `; label_source changed: ${moved.join(", ")}` : ""}.\n`);
}

/** Applies an attachment's labels again from its stored pages, after a pin or the rules changed. */
export function relabel(db: DB, data: DB, key: string): string {
  const file = db.prepare("SELECT md5, pdf_producer, pdf_creator, pdf_metadata_read FROM files WHERE attachment_key = ? AND page_count IS NOT NULL").get(key) as
    { md5: string | null; pdf_producer: string | null; pdf_creator: string | null; pdf_metadata_read: number | null } | undefined;
  if (!file) throw new Error(`${key} isn't indexed yet.`);
  const rows = db.prepare("SELECT page_index, pdf_label, margins, text FROM pages WHERE attachment_key = ? ORDER BY page_index").all(key) as
    { page_index: number; pdf_label: string | null; margins: string | null; text: string }[];
  const pages: LabelPage[] = rows.map((r) => ({ page_index: r.page_index, label: r.pdf_label, text: r.text, margins: r.margins ? JSON.parse(r.margins) as string[] : undefined }));
  const parent = db.prepare("SELECT i.pages FROM attachments a JOIN items i ON i.key = a.parent_key WHERE a.key = ?").pluck().get(key) as string | null;
  const metadata = file.pdf_metadata_read ? { producer: file.pdf_producer, creator: file.pdf_creator } : undefined;
  const decision = decideLabels(pages, { zoteroPages: parent ?? null, pin: pinFor(data, key, file.md5), metadata });
  const update = db.prepare("UPDATE pages SET label = ? WHERE attachment_key = ? AND page_index = ?");
  db.transaction(() => {
    for (const [i, r] of rows.entries()) update.run(decision.labels[i] ?? null, key, r.page_index);
    db.prepare("UPDATE files SET label_source = ?, numbering = ? WHERE attachment_key = ?")
      .run(decision.source, numberingOf(decision), key);
  })();
  return decision.source;
}
