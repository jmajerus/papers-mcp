import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { type LabelRange, type TextQuality, damagedSpellings, labelStyle } from "@jmajerus/pdf-text";
import { reanchorAnchors } from "./anchors.js";
import type { Config } from "./config.js";
import { type DB, getMeta, now } from "./db.js";
import { filePath, pinFor, relabel } from "./indexer.js";
import { labelToSend } from "./labels.js";
import { renderPdfPage } from "./pdf.js";
import { fetchAttachment } from "./webdav.js";

/** The tools' work (src/mcp.ts registers them). Everything reads the index; only pin_page_labels writes, to data.db. */

export class ToolError extends Error {}

export interface Stores { db: DB; data: DB; config: Config }

export interface ItemRow { key: string; item_type: string; title: string; creators: string; year: number | null; venue: string | null; doi: string | null; citekey: string | null; pages: string | null; trashed: number }
export interface FileRow {
  attachment_key: string; filename: string | null; status: string | null; error: string | null; page_count: number | null;
  label_source: string | null; numbering: string | null; quality: string | null; md5: string | null; date_added: string | null;
  pdf_producer: string | null; pdf_creator: string | null;
}
interface PageRow { page_index: number; label: string | null; section: string | null; text: string }

function authors(creators: string): string[] {
  const all = JSON.parse(creators) as { type: string; name: string }[];
  const named = all.filter((c) => c.type === "author");
  return (named.length ? named : all).map((c) => c.name);
}

export function describe(item: ItemRow, library: string) {
  return {
    paper: item.key, key: `zotero:${library}/${item.key}`, citekey: item.citekey, item_type: item.item_type, title: item.title,
    authors: authors(item.creators), year: item.year, venue: item.venue, doi: item.doi, pages: item.pages,
  };
}

/** A paper by its Zotero item key, attachment key, zotero:<library>/<key>, or citekey (with or without @). */
export function resolvePaper(s: Stores, id: string): ItemRow {
  const raw = id.trim().replace(/^@/, "").replace(/^zotero:(?:users|groups)\/\d+\//, "");
  const get = s.db.prepare("SELECT key, item_type, title, creators, year, venue, doi, citekey, pages, trashed FROM items WHERE key = ?");
  let item = get.get(raw) as ItemRow | undefined;
  if (!item) {
    const parent = s.db.prepare("SELECT parent_key FROM attachments WHERE key = ?").pluck().get(raw) as string | undefined;
    if (parent) item = get.get(parent) as ItemRow | undefined;
  }
  if (!item) {
    const found = s.db.prepare("SELECT key, item_type, title, creators, year, venue, doi, citekey, pages, trashed FROM items WHERE citekey = ? AND trashed = 0").all(raw) as ItemRow[];
    if (found.length > 1) throw new ToolError(`The citekey ${raw} names ${found.length} papers (${found.map((f) => f.key).join(", ")}); pass the Zotero item key.`);
    item = found[0];
  }
  if (!item) throw new ToolError(`No paper ${id}. Pass a Zotero item key, a citekey, or zotero:<library>/<key>; search_papers finds papers. Books are corpus-mcp's.`);
  if (item.trashed) throw new ToolError(`${id} is in Zotero's trash.`);
  return item;
}

export function files(s: Stores, item: string): FileRow[] {
  return s.db.prepare(`SELECT a.key AS attachment_key, a.filename, a.md5, a.date_added, f.status, f.error, f.page_count, f.label_source, f.numbering, f.quality,
    f.pdf_producer, f.pdf_creator
    FROM attachments a LEFT JOIN files f ON f.attachment_key = a.key
    WHERE a.parent_key = ? AND a.content_type = 'application/pdf' AND a.link_mode IN ('imported_file', 'imported_url') AND a.trashed = 0
    ORDER BY a.date_added, a.key`).all(item) as FileRow[];
}

/** The PDF to read: the one named, else the paper's first indexed PDF. */
function pickFile(s: Stores, item: ItemRow, attachment?: string): FileRow & { page_count: number } {
  const all = files(s, item.key);
  if (!all.length) throw new ToolError(`${item.citekey ?? item.key} has no stored PDF in Zotero, so there is no text to read.`);
  const file = attachment ? all.find((f) => f.attachment_key === attachment) : all.find((f) => f.page_count !== null) ?? all[0];
  if (!file) throw new ToolError(`${attachment} is not one of ${item.key}'s PDFs (${all.map((f) => f.attachment_key).join(", ")}).`);
  if (file.page_count === null) {
    const why = file.status === "missing" ? "its file isn't on the WebDAV server yet" : file.status === "failed" ? `it failed: ${file.error}` : "it hasn't been indexed yet";
    throw new ToolError(`${item.citekey ?? item.key}'s PDF ${file.attachment_key} can't be read: ${why}.`);
  }
  return file as FileRow & { page_count: number };
}

function pageByLabel(s: Stores, key: string, label: string): number {
  const found = s.db.prepare("SELECT page_index FROM pages WHERE attachment_key = ? AND label = ? COLLATE NOCASE").pluck().all(key, label.trim()) as number[];
  if (!found.length) throw new ToolError(`No page is labelled ${label}. get_paper_outline gives the labels' range and where they come from.`);
  if (found.length > 1) throw new ToolError(`Page label ${label} is on file pages ${found.map((i) => i + 1).join(", ")}; pass file_page.`);
  return found[0] + 1;
}

/** A search query as FTS5 takes it: words ANDed, "phrases" kept, word* a prefix, and each word also as a text that dropped its ligature letters would spell it. */
export function ftsQuery(query: string): string {
  const parts: string[] = [];
  for (const m of query.matchAll(/"([^"]*)"|(\S+)/g)) {
    if (m[1] !== undefined) {
      const phrase = m[1].replace(/[^\p{L}\p{N}\s'-]/gu, " ").trim();
      if (phrase) parts.push(`"${phrase}"`);
      continue;
    }
    const prefix = m[2].endsWith("*");
    const word = m[2].replace(/[^\p{L}\p{N}'-]/gu, "");
    if (!word) continue;
    if (prefix) { parts.push(`"${word}"*`); continue; }
    const forms = [word, ...damagedSpellings(word)];
    parts.push(forms.length > 1 ? `(${forms.map((f) => `"${f}"`).join(" OR ")})` : `"${word}"`);
  }
  if (!parts.length) throw new ToolError("Give at least one word to search for.");
  return parts.join(" AND ");
}

export interface SearchArgs { query: string; paper?: string; author?: string; venue?: string; item_type?: string; year_from?: number; year_to?: number; limit?: number; advanced?: boolean }

export function searchPapers(s: Stores, args: SearchArgs) {
  const where = ["passages MATCH ?", "i.trashed = 0", "a.trashed = 0", "f.status = 'indexed'"];
  const params: unknown[] = [args.advanced ? args.query : ftsQuery(args.query)];
  if (args.paper) { where.push("i.key = ?"); params.push(resolvePaper(s, args.paper).key); }
  if (args.author) { where.push("i.creators LIKE ?"); params.push(`%${args.author}%`); }
  if (args.venue) { where.push("i.venue LIKE ?"); params.push(`%${args.venue}%`); }
  if (args.item_type) { where.push("i.item_type = ?"); params.push(args.item_type); }
  if (args.year_from) { where.push("i.year >= ?"); params.push(args.year_from); }
  if (args.year_to) { where.push("i.year <= ?"); params.push(args.year_to); }
  params.push(args.limit ?? 10);
  let rows: (ItemRow & { attachment_key: string; page_index: number; label: string | null; section: string | null; snippet: string })[];
  try {
    rows = s.db.prepare(`SELECT i.*, p.attachment_key, p.page_index, pg.label, pg.section, snippet(passages, 0, '«', '»', '…', 32) AS snippet
      FROM passages p JOIN pages pg ON pg.attachment_key = p.attachment_key AND pg.page_index = p.page_index
      JOIN attachments a ON a.key = p.attachment_key JOIN items i ON i.key = a.parent_key JOIN files f ON f.attachment_key = p.attachment_key
      WHERE ${where.join(" AND ")} ORDER BY bm25(passages) LIMIT ?`).all(...params) as typeof rows;
  } catch (error) {
    if (args.advanced) throw new ToolError(`FTS5 refused the query: ${(error as Error).message}`);
    throw error;
  }
  const library = s.config.zotero.library;
  return {
    results: rows.map((r) => ({
      paper: r.key, citekey: r.citekey, title: r.title, authors: authors(r.creators), year: r.year, venue: r.venue,
      attachment: r.attachment_key, file_page: r.page_index + 1, page_label: r.label, section: r.section, snippet: r.snippet,
    })),
    ...(rows.length ? {} : { note: `Nothing found. ${indexedCount(s)} of the library's papers have searchable text; status says which can't be read and why.` }),
    library,
  };
}

const indexedCount = (s: Stores) => s.db.prepare("SELECT COUNT(DISTINCT a.parent_key) FROM files f JOIN attachments a ON a.key = f.attachment_key WHERE f.status = 'indexed'").pluck().get() as number;

export interface ReadArgs { paper: string; attachment?: string; file_page?: number; end_file_page?: number; page_label?: string; end_page_label?: string; section?: string; max_chars?: number }

export function readPaper(s: Stores, args: ReadArgs): string {
  const item = resolvePaper(s, args.paper);
  const file = pickFile(s, item, args.attachment);
  const key = file.attachment_key;
  let first: number;
  let last: number;
  if (args.section) {
    const rows = s.db.prepare("SELECT page_index FROM pages WHERE attachment_key = ? AND (section = ? OR section LIKE ? OR section LIKE ?) ORDER BY page_index")
      .pluck().all(key, args.section, `% › ${args.section}`, `${args.section} › %`) as number[];
    if (!rows.length) throw new ToolError(`No section "${args.section}". get_paper_outline lists them.`);
    first = rows[0] + 1;
    last = rows.at(-1)! + 1;
  } else {
    first = args.page_label ? pageByLabel(s, key, args.page_label) : args.file_page ?? 1;
    last = args.end_page_label ? pageByLabel(s, key, args.end_page_label) : args.end_file_page ?? first;
  }
  if (first < 1 || first > file.page_count) throw new ToolError(`file_page ${first} is outside 1–${file.page_count}.`);
  if (last < first) throw new ToolError(`The range ends (file_page ${last}) before it starts (file_page ${first}).`);
  last = Math.min(last, file.page_count);
  const max = args.max_chars ?? 12000;
  const pages = s.db.prepare("SELECT page_index, label, section, text FROM pages WHERE attachment_key = ? AND page_index BETWEEN ? AND ? ORDER BY page_index")
    .all(key, first - 1, last - 1) as PageRow[];
  const out: string[] = [`${item.citekey ?? item.key}: ${item.title} (PDF ${key}, ${file.page_count} pages; page labels: ${file.label_source})`];
  if (file.status === "no_text") out.push("This PDF has (almost) no text layer: it is a scan. render_page shows its pages; OCR comes with Paperless intake.");
  let used = out[0].length;
  for (const p of pages) {
    const block = `\n— file_page ${p.page_index + 1}${p.label ? ` · page ${p.label}` : ""}${p.section ? ` · ${p.section}` : ""} —\n${p.text}`;
    if (used + block.length > max && p.page_index + 1 > first) {
      out.push(`\n[Stopped at max_chars. Continue with file_page ${p.page_index + 1}.]`);
      break;
    }
    out.push(block);
    used += block.length;
  }
  return out.join("\n");
}

interface Numbering {
  inferred: { offset: number; evidence: unknown; suggested_pin: LabelRange } | null;
  zotero_pages: string | null;
  /** Unpaginated detection (absent before pdf-text 1.2.0's decision): tier 1, a converter; tier 2, an ambiguous or unnamed maker. */
  detected?: { tier: 1 | 2; producer: string | null } | null;
  unpaginated_hint?: boolean;
  notes: string[];
}

function labelInfo(s: Stores, file: FileRow & { page_count: number }, pages: { first: string | null; last: string | null }) {
  const numbering = file.numbering ? JSON.parse(file.numbering) as Numbering : null;
  const made = file.pdf_producer || file.pdf_creator ? { pdf_producer: file.pdf_producer, pdf_creator: file.pdf_creator } : {};
  let unpaginated: string | undefined;
  if (file.label_source === "unpaginated") {
    unpaginated = pinFor(s.data, file.attachment_key, file.md5) === "unpaginated"
      ? "Pinned as unpaginated (pin_page_labels unpaginated: true): the PDF has no printed page numbers, so its pages have no page_label and quotes from it are cited by section. pin_page_labels clear: true undoes it."
      : `Detected as unpaginated: ${numbering?.detected?.producer ?? "a converter"} made it from a reflowable text, and it has no page-label metadata and no printed page numbers were found, so its pages have no page_label and quotes from it are cited by section. If it does print an edition's page numbers, check one with render_page and pin them with pin_page_labels.`;
  }
  return {
    source: file.label_source, first: pages.first, last: pages.last, ...made,
    inferred: numbering?.inferred ? { first_page_printed: String(1 - numbering.inferred.offset), evidence: numbering.inferred.evidence, suggested_pin: numbering.inferred.suggested_pin } : null,
    zotero_pages: numbering?.zotero_pages ?? null,
    ...(numbering?.unpaginated_hint ? { unpaginated_hint: true } : {}),
    ...(numbering?.notes.length ? { notes: numbering.notes } : {}),
    ...(file.label_source === "file" ? { warning: `page_label is the file position, not a printed number${numbering?.unpaginated_hint ? ", and the PDF may print no page numbers at all" : ""}: check a page with render_page, then pin the numbering with pin_page_labels (file_page and page_label), or pin_page_labels unpaginated: true if the PDF has no printed page numbers. Until then quote-mcp is sent no page label for it.` } : {}),
    ...(unpaginated ? { note: unpaginated } : {}),
  };
}

export function paperOutline(s: Stores, id: string, attachment?: string) {
  const item = resolvePaper(s, id);
  const all = files(s, item.key);
  const base = { ...describe(item, s.config.zotero.library), pdfs: all.map((f) => ({ attachment: f.attachment_key, filename: f.filename, status: f.status ?? "not_indexed", pages: f.page_count, ...(f.error ? { error: f.error } : {}) })) };
  if (!all.some((f) => f.page_count !== null) && !attachment) return { ...base, note: all.length ? "No PDF of this paper is indexed yet; pdfs says why." : "This paper has no stored PDF in Zotero." };
  const file = pickFile(s, item, attachment);
  const key = file.attachment_key;
  const label = (i: number | null) => (i === null ? null : s.db.prepare("SELECT label FROM pages WHERE attachment_key = ? AND page_index = ?").pluck().get(key, i) as string | null);
  const outline = (s.db.prepare("SELECT level, title, start_page FROM outline WHERE attachment_key = ? ORDER BY ord").all(key) as { level: number; title: string; start_page: number | null }[])
    .map((o) => ({ level: o.level, title: o.title, file_page: o.start_page === null ? null : o.start_page + 1, page_label: label(o.start_page) }));
  return {
    ...base, attachment: key, page_count: file.page_count, outline,
    ...(outline.length ? {} : { note: "The PDF has no outline; read_paper by page range." }),
    page_labels: labelInfo(s, file, { first: label(0), last: label(file.page_count - 1) }),
    text_quality: file.quality ? JSON.parse(file.quality) as TextQuality : null,
  };
}

async function fileBytes(s: Stores, key: string, filename: string | null): Promise<Uint8Array> {
  const path = filePath(s.config.filesDir, key);
  if (existsSync(path)) return new Uint8Array(readFileSync(path));
  if (!s.config.webdav) throw new ToolError("The PDF isn't kept here and WebDAV isn't configured.");
  return fetchAttachment(s.config.webdav, key, filename);
}

export async function renderPaperPage(s: Stores, args: { paper: string; attachment?: string; file_page?: number; page_label?: string; scale?: number }) {
  const item = resolvePaper(s, args.paper);
  const file = pickFile(s, item, args.attachment);
  const page = args.page_label ? pageByLabel(s, file.attachment_key, args.page_label) : args.file_page ?? 1;
  if (page < 1 || page > file.page_count) throw new ToolError(`file_page ${page} is outside 1–${file.page_count}.`);
  const image = await renderPdfPage(await fileBytes(s, file.attachment_key, file.filename), page, args.scale ?? 1.5);
  const label = s.db.prepare("SELECT label FROM pages WHERE attachment_key = ? AND page_index = ?").pluck().get(file.attachment_key, page - 1) as string | null;
  return { image, caption: `${item.citekey ?? item.key}, file_page ${page}${label ? ` (page ${label}, ${file.label_source})` : ""}` };
}

/**
 * CSL JSON from holdings-mcp's bibliography (the Zotero record, as Zotero's fields map to CSL): by citekey when the
 * item has one, so the CSL id is the key a document cites; else by Zotero key (keys=, holdings-mcp PR #10).
 */
async function cslFromHoldings(s: Stores, item: ItemRow): Promise<{ csl: Record<string, unknown> | null; warning?: string }> {
  if (!s.config.holdingsUrl) return { csl: null, warning: "PAPERS_HOLDINGS_URL is off, so there is no CSL record." };
  const name = item.citekey ? `citekey ${item.citekey}` : `zotero:${s.config.zotero.library}/${item.key}`;
  const query = item.citekey ? `citekeys=${encodeURIComponent(item.citekey)}` : `keys=${encodeURIComponent(`zotero:${s.config.zotero.library}/${item.key}`)}`;
  try {
    const res = await fetch(`${s.config.holdingsUrl}/api/bibliography?${query}`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) {
      await res.body?.cancel();
      return { csl: null, warning: `holdings-mcp answered ${res.status} when asked for ${name}'s CSL record${item.citekey ? "" : " (asking by Zotero key needs holdings-mcp PR #10; the item has no citekey)"}.` };
    }
    const body = await res.json() as { items?: Record<string, unknown>[]; ambiguous?: { candidates: string[] }[] };
    if (body.items?.[0]) return { csl: body.items[0] };
    if (body.ambiguous?.length) return { csl: null, warning: `holdings-mcp says ${name} names several works (${body.ambiguous[0].candidates.join(", ")}).` };
    return { csl: null, warning: `holdings-mcp has no work for ${name} yet (it refreshes every few minutes).` };
  } catch (error) {
    return { csl: null, warning: `holdings-mcp didn't answer for the CSL record: ${(error as Error).message}.` };
  }
}

export interface CiteArgs { paper: string; attachment?: string; file_page?: number; end_file_page?: number; page_label?: string; end_page_label?: string }

export async function citePassage(s: Stores, args: CiteArgs) {
  const item = resolvePaper(s, args.paper);
  const warnings: string[] = [];
  let position: Record<string, unknown> | null = null;
  let locator: { label: "page"; locator: string } | null = null;
  if (args.file_page || args.page_label) {
    const file = pickFile(s, item, args.attachment);
    const key = file.attachment_key;
    const first = args.page_label ? pageByLabel(s, key, args.page_label) : args.file_page!;
    const last = args.end_page_label ? pageByLabel(s, key, args.end_page_label) : args.end_file_page ?? first;
    if (first < 1 || last > file.page_count || last < first) throw new ToolError(`Pages ${first}–${last} are outside 1–${file.page_count} or reversed.`);
    const page = s.db.prepare("SELECT label, section FROM pages WHERE attachment_key = ? AND page_index = ?");
    const stored = page.get(key, first - 1) as { label: string | null; section: string | null };
    // A file position is never cited as a printed page: only printed numbering gives a locator.
    const a = { ...stored, label: labelToSend(stored.label, file.label_source) };
    const b = { label: labelToSend((page.get(key, last - 1) as { label: string | null }).label, file.label_source) };
    if (a.label) locator = { label: "page", locator: b.label && b.label !== a.label ? `${a.label}–${b.label}` : a.label };
    else if (file.label_source === "unpaginated") warnings.push("The PDF is unpaginated (get_paper_outline says whether pinned or detected): it has no printed page numbers, so there is no locator. Cite it by section.");
    else if (file.label_source === "file") warnings.push("The PDF's page labels are only file positions, so there is no locator. Check a page with render_page, then pin the printed numbering with pin_page_labels (file_page and page_label), or pin_page_labels unpaginated: true if it has no printed page numbers; until then cite it by section.");
    else warnings.push("The page has no label, so there is no locator.");
    position = { attachment: key, file_page: first, end_file_page: last, page_label: a.label, end_page_label: b.label, section: a.section, label_source: file.label_source };
    if (file.label_source !== "pinned" && file.numbering) warnings.push(...(JSON.parse(file.numbering) as { notes: string[] }).notes);
    if (file.label_source === "inferred") warnings.push("The printed page was read from the folios; render_page shows the page if the citation needs checking.");
  }
  const { csl, warning } = await cslFromHoldings(s, item);
  if (warning) warnings.push(warning);
  if (!item.citekey) warnings.push("The Zotero item has no citekey yet (Better BibTeX gives one when it syncs), so the CSL id is its Zotero key.");
  return { ...describe(item, s.config.zotero.library), csl, locator, position, ...(warnings.length ? { warnings } : {}) };
}

export interface PinArgs { paper: string; attachment?: string; file_page?: number; page_label?: string; ranges?: LabelRange[]; clear?: boolean; unpaginated?: boolean }

export function pinPageLabels(s: Stores, args: PinArgs, by?: string) {
  const item = resolvePaper(s, args.paper);
  const file = pickFile(s, item, args.attachment);
  const key = file.attachment_key;
  const numbering = args.ranges !== undefined || args.file_page !== undefined || args.page_label !== undefined;
  if (args.unpaginated && (numbering || args.clear)) throw new ToolError("unpaginated: true can't be given with ranges, file_page and page_label, or clear: true.");
  if (args.clear) {
    s.data.prepare("DELETE FROM label_pins WHERE attachment_key = ?").run(key);
  } else if (args.unpaginated) {
    s.data.prepare(`INSERT INTO label_pins (attachment_key, md5, ranges, pinned_by, pinned_at, unpaginated) VALUES (?, ?, '[]', ?, ?, 1)
      ON CONFLICT (attachment_key) DO UPDATE SET md5 = excluded.md5, ranges = excluded.ranges, pinned_by = excluded.pinned_by, pinned_at = excluded.pinned_at,
        unpaginated = excluded.unpaginated`).run(key, file.md5, by ?? null, now());
  } else {
    const ranges = args.ranges ?? (args.file_page && args.page_label ? [{ file_page: args.file_page, page_label: args.page_label }] : null);
    if (!ranges?.length) throw new ToolError("Give file_page and page_label, or ranges, or unpaginated: true, or clear: true.");
    for (const r of ranges) {
      if (r.file_page < 1 || r.file_page > file.page_count) throw new ToolError(`file_page ${r.file_page} is outside 1–${file.page_count}.`);
      if (!labelStyle(r.page_label)) throw new ToolError(`"${r.page_label}" is neither an arabic nor a roman number.`);
    }
    const sorted = [...ranges].sort((a, b) => a.file_page - b.file_page);
    s.data.prepare(`INSERT INTO label_pins (attachment_key, md5, ranges, pinned_by, pinned_at, unpaginated) VALUES (?, ?, ?, ?, ?, 0)
      ON CONFLICT (attachment_key) DO UPDATE SET md5 = excluded.md5, ranges = excluded.ranges, pinned_by = excluded.pinned_by, pinned_at = excluded.pinned_at,
        unpaginated = excluded.unpaginated`)
      .run(key, file.md5, JSON.stringify(sorted), by ?? null, now());
  }
  const source = relabel(s.db, s.data, key);
  // Quotes on this PDF now cite the new labels.
  reanchorAnchors(s.db, s.data);
  const label = (i: number) => s.db.prepare("SELECT label FROM pages WHERE attachment_key = ? AND page_index = ?").pluck().get(key, i) as string | null;
  return { paper: item.key, citekey: item.citekey, attachment: key, label_source: source, first_page_label: label(0), last_page_label: label(file.page_count - 1) };
}

export function papersStatus(s: Stores) {
  const count = (sql: string, ...p: unknown[]) => s.db.prepare(sql).pluck().get(...p) as number;
  const byStatus = Object.fromEntries((s.db.prepare("SELECT status, COUNT(*) AS n FROM files GROUP BY status").all() as { status: string; n: number }[]).map((r) => [r.status, r.n]));
  const bySource = Object.fromEntries((s.db.prepare("SELECT label_source, COUNT(*) AS n FROM files WHERE label_source IS NOT NULL GROUP BY label_source").all() as { label_source: string; n: number }[]).map((r) => [r.label_source, r.n]));
  const problems = s.db.prepare(`SELECT i.key AS paper, i.citekey, i.title, f.attachment_key AS attachment, a.filename, f.status, f.error FROM files f JOIN attachments a ON a.key = f.attachment_key
    JOIN items i ON i.key = a.parent_key WHERE f.status IN ('failed', 'no_text', 'missing') ORDER BY f.status, i.citekey LIMIT 50`).all();
  const papers = count("SELECT COUNT(*) FROM items WHERE trashed = 0");
  const withPdf = count(`SELECT COUNT(DISTINCT i.key) FROM items i JOIN attachments a ON a.parent_key = i.key WHERE i.trashed = 0 AND a.trashed = 0
    AND a.content_type = 'application/pdf' AND a.link_mode IN ('imported_file', 'imported_url')`);
  return {
    library: s.config.zotero.library,
    papers: { total: papers, with_pdf: withPdf, without_pdf: papers - withPdf, searchable: indexedCount(s) },
    by_type: Object.fromEntries((s.db.prepare("SELECT item_type, COUNT(*) AS n FROM items WHERE trashed = 0 GROUP BY item_type ORDER BY n DESC").all() as { item_type: string; n: number }[]).map((r) => [r.item_type, r.n])),
    files: byStatus, page_labels: bySource, pinned: s.data.prepare("SELECT COUNT(*) FROM label_pins").pluck().get() as number,
    problems,
    zotero: { source: s.config.zotero.apiBase, version: Number(getMeta(s.db, "zotero_version") ?? 0), synced_at: getMeta(s.db, "zotero_synced_at") ?? null, error: getMeta(s.db, "zotero_error") ?? null },
    webdav: s.config.webdav ? s.config.webdav.url : "not configured",
    last_index: { at: getMeta(s.db, "index_at") ?? null, error: getMeta(s.db, "index_error") ?? null },
    public_catalogue: { level: s.config.public.level, error: getMeta(s.db, "public_error") ?? null },
    intake: Object.fromEntries((s.data.prepare("SELECT status, COUNT(*) AS n FROM intake GROUP BY status").all() as { status: string; n: number }[]).map((r) => [r.status, r.n])),
  };
}

/** holdings-mcp's feed (PLAN.md, Suite integration): each paper with searchable text, so find_work can list papers-mcp as its text holding. */
export function papersFeed(s: Stores): { body: string; etag: string } {
  const rows = s.db.prepare(`SELECT i.key, i.citekey, i.title, i.year, f.attachment_key, f.page_count, f.label_source, f.indexed_at
    FROM files f JOIN attachments a ON a.key = f.attachment_key JOIN items i ON i.key = a.parent_key
    WHERE f.status = 'indexed' AND i.trashed = 0 AND a.trashed = 0 ORDER BY i.key, a.date_added, a.key`).all() as
    { key: string; citekey: string | null; title: string; year: number | null; attachment_key: string; page_count: number; label_source: string; indexed_at: string }[];
  const papers = new Map<string, { zotero: { library: string; key: string }; citekey: string | null; title: string; year: number | null; has_text: true; pdfs: { attachment: string; pages: number; page_labels: string }[] }>();
  for (const r of rows) {
    const p = papers.get(r.key) ?? { zotero: { library: s.config.zotero.library, key: r.key }, citekey: r.citekey, title: r.title, year: r.year, has_text: true as const, pdfs: [] };
    p.pdfs.push({ attachment: r.attachment_key, pages: r.page_count, page_labels: r.label_source });
    papers.set(r.key, p);
  }
  const body = JSON.stringify({ version: 1, papers: [...papers.values()] });
  return { body, etag: `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"` };
}
