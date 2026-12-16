import { createHash, randomUUID } from "node:crypto";
import { CONTEXT, HAS_LIGATURE, type MatchPage, type QuoteAnchor, damagedSpellings, joinedPageText, locate, normalizeQuote } from "@jmajerus/pdf-text";
import { type DB, getMeta, now, setMeta } from "./db.js";
import { labelToSend } from "./labels.js";
import type { Stores } from "./papers.js";

/**
 * Verify and anchors for quote-mcp (PLAN.md stage 5; shapes agreed with quote-mcp, after corpus-mcp's for books).
 * quote-mcp owns the quote; papers-mcp checks its words against a paper's PDF text (POST /api/verify), keeps
 * where they are (POST and DELETE /api/anchors), and finds them again after a re-index or a page-label pin,
 * numbering every change so quote-mcp can follow them (GET /api/anchors/changes). GET /api/papers/items lists
 * the papers with text, so quote-mcp knows which works to send here. An anchor's wording is kept only to find
 * it again.
 */

export const MAX_QUOTE = 2000;

/** The paper a verify or anchor names: its Zotero library and item key, title, and citekey. */
export interface ItemRef { library: string; key: string; title: string; citekey: string | null }

/** An anchor as the API sends it. Pages are 0-based indices into the stored pages: opaque to callers. */
export interface Anchor {
  zotero: { library: string; key: string };
  /** The PDF attachment the words are in: a paper can have more than one. */
  attachment: string;
  sha256: string | null;
  start_page: number; start_offset: number; end_page: number; end_offset: number;
  /** Printed page labels: null unless label_source is printed numbering (pinned, pdf, inferred, zotero_pages). */
  page_label: string | null; end_page_label: string | null;
  /** Where the PDF's page labels come from (files.label_source); "file" and "unpaginated" have no printed page to cite. */
  label_source: string | null;
  section: string | null;
  prefix: string; suffix: string; text: string;
  /** The printed reading, when the stored text lost letters to ligatures; as corpus-mcp's anchors carry it. */
  reading?: string;
}

interface AnchorRow {
  quote_id: number; library: string; item_key: string; attachment_key: string; sha256: string | null;
  start_page: number; start_offset: number; end_page: number; end_offset: number;
  page_label: string | null; end_page_label: string | null; section: string | null;
  prefix: string; suffix: string; text: string; reading: string | null; status: "verified" | "orphaned"; created_at: string; updated_at: string;
  label_source: string | null;
}

type ChangeKind = "stored" | "replaced" | "reanchored" | "orphaned" | "found" | "deleted";

/** An answer for the HTTP layer: a status and a JSON body (none for 204). */
export interface ApiAnswer { status: number; body?: unknown }

interface ItemRow { key: string; title: string; citekey: string | null }
interface PdfRow { attachment_key: string; sha256: string | null; page_count: number; label_source: string | null }

const ZOTERO_KEY = /^zotero:((?:users|groups)\/\d+)\/([A-Za-z0-9]+)$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const bad = (error: string): ApiAnswer => ({ status: 400, body: { error } });

/** The papers a key names: zotero:<library>/<key> (this library only), an item key, or a citekey (with or without @). */
function itemsFor(s: Stores, key: string): ItemRow[] {
  const get = (where: string, value: string) =>
    s.db.prepare(`SELECT key, title, citekey FROM items WHERE ${where} AND trashed = 0 ORDER BY key`).all(value) as ItemRow[];
  const zotero = key.match(ZOTERO_KEY);
  if (zotero) return zotero[1] === s.config.zotero.library ? get("key = ?", zotero[2]) : [];
  const raw = key.replace(/^@/, "");
  const byKey = get("key = ?", raw);
  return byKey.length ? byKey : get("citekey = ?", raw);
}

const ref = (s: Stores, item: ItemRow): ItemRef => ({ library: s.config.zotero.library, key: item.key, title: item.title, citekey: item.citekey });

/** A paper's indexed PDFs, in the order its other tools read them (the first is the one they read by default). */
function indexedPdfs(db: DB, itemKey: string): PdfRow[] {
  return db.prepare(`SELECT f.attachment_key, f.sha256, f.page_count, f.label_source FROM files f JOIN attachments a ON a.key = f.attachment_key
    WHERE a.parent_key = ? AND a.trashed = 0 AND f.status = 'indexed' ORDER BY a.date_added, a.key`).all(itemKey) as PdfRow[];
}

function pagesOf(db: DB, attachment: string, from: number, to: number): MatchPage[] {
  return db.prepare("SELECT page_index, label, section AS section_path, text FROM pages WHERE attachment_key = ? AND page_index BETWEEN ? AND ? ORDER BY page_index")
    .all(attachment, Math.max(0, from), to) as MatchPage[];
}

/** Words of a quote worth looking up: the longest, those without ligature runs first (they are indexed as written). */
function lookupWords(text: string, max: number): string[] {
  const all = [...new Set(normalizeQuote(text).split(/[^\p{L}\p{N}']+/u).filter(Boolean))];
  // Short words only ("the end", "AI"): look those up, rather than not looking at all.
  const long = all.filter((w) => w.length > 3);
  return (long.length ? long : all)
    .sort((a, b) => Number(HAS_LIGATURE.test(a)) - Number(HAS_LIGATURE.test(b)) || b.length - a.length).slice(0, max);
}

/** Each word as any of its spellings in a text that lost ligature letters ("afer", "dierent"). */
const spellings = (w: string) => {
  const forms = [...new Set([w, ...damagedSpellings(w)])].map((v) => `"${v.replace(/"/g, '""')}"`);
  return forms.length > 1 ? `(${forms.join(" OR ")})` : forms[0];
};

/**
 * The quote's place in one PDF, searched outward from the given page (0-based): that page, a page either side
 * (a quote crossing a page break), two either side, then the pages the full-text index suggests, as corpus-mcp
 * searches a book.
 */
export function findIn(db: DB, attachment: string, page: number | undefined, text: string): QuoteAnchor | null {
  const tried = new Set<string>();
  const attempt = (from: number, to: number) => {
    const key = `${from}-${to}`;
    if (tried.has(key)) return null;
    tried.add(key);
    const pages = pagesOf(db, attachment, from, to);
    return pages.length ? locate(pages, text, { ligatures: true }) : null;
  };
  if (page !== undefined) {
    for (const [from, to] of [[page, page], [page, page + 1], [page - 1, page], [page - 2, page + 2]]) {
      const hit = attempt(from, to);
      if (hit) return hit;
    }
  }
  const words = lookupWords(text, 4);
  if (!words.length) return null;
  // All the words on one page first; then any of them, for a quote that crosses a page break and so has its
  // words on two pages, neither holding them all.
  const pages = db.prepare(`SELECT DISTINCT page_index FROM passages WHERE passages MATCH ? AND attachment_key = ? ORDER BY bm25(passages) LIMIT 6`).pluck();
  for (const joiner of [" AND ", " OR "]) {
    for (const q of pages.all(words.map(spellings).join(joiner), attachment) as number[]) {
      const hit = attempt(q - 1, q + 1);
      if (hit) return hit;
    }
  }
  return null;
}

/** Passages near the quote's words, for one that couldn't be found as written. */
function closest(db: DB, pdfs: PdfRow[], text: string) {
  const words = lookupWords(text, 8);
  if (!words.length || !pdfs.length) return [];
  const rows = db.prepare(`SELECT p.attachment_key, p.page_index, pg.label, pg.section, f.label_source, snippet(passages, 0, '«', '»', '…', 30) AS snippet
    FROM passages p JOIN pages pg ON pg.attachment_key = p.attachment_key AND pg.page_index = p.page_index
    JOIN files f ON f.attachment_key = p.attachment_key
    WHERE passages MATCH ? AND p.attachment_key IN (SELECT value FROM json_each(?)) ORDER BY bm25(passages) LIMIT 3`)
    .all(words.map(spellings).join(" OR "), JSON.stringify(pdfs.map((p) => p.attachment_key))) as
    { attachment_key: string; page_index: number; label: string | null; section: string | null; label_source: string | null; snippet: string }[];
  return rows.map((r) => {
    const label = labelToSend(r.label, r.label_source);
    return { attachment: r.attachment_key, file_page: r.page_index + 1, page_label: label, label_source: r.label_source, section: r.section, locator: locator(label, null), snippet: r.snippet };
  });
}

/** A printed page or range ("p. 211–212"); null when the page has no label. */
function locator(start: string | null, end: string | null): string | null {
  return start ? `p. ${start}${end && end !== start ? `–${end}` : ""}` : null;
}

function anchorOf(db: DB, library: string, itemKey: string, pdf: PdfRow, a: QuoteAnchor): Anchor {
  const page = db.prepare<[string, number], { label: string | null; section: string | null }>("SELECT label, section FROM pages WHERE attachment_key = ? AND page_index = ?");
  const s = page.get(pdf.attachment_key, a.start_page);
  const e = page.get(pdf.attachment_key, a.end_page);
  return {
    zotero: { library, key: itemKey }, attachment: pdf.attachment_key, sha256: pdf.sha256,
    start_page: a.start_page, start_offset: a.start_offset, end_page: a.end_page, end_offset: a.end_offset,
    page_label: labelToSend(s?.label ?? null, pdf.label_source), end_page_label: labelToSend(e?.label ?? null, pdf.label_source),
    label_source: pdf.label_source, section: s?.section ?? null,
    prefix: a.prefix, suffix: a.suffix, text: a.text,
    ...(a.reading && a.reading !== a.text ? { reading: a.reading } : {}),
  };
}

const fromRow = (r: AnchorRow): Anchor => ({
  zotero: { library: r.library, key: r.item_key }, attachment: r.attachment_key, sha256: r.sha256,
  start_page: r.start_page, start_offset: r.start_offset, end_page: r.end_page, end_offset: r.end_offset,
  page_label: r.page_label, end_page_label: r.end_page_label, label_source: r.label_source, section: r.section,
  prefix: r.prefix, suffix: r.suffix, text: r.text, ...(r.reading ? { reading: r.reading } : {}),
});

/**
 * POST /api/verify { item, text, file_page? }: is this text in this paper, and where? `item` is
 * zotero:<library>/<key>, an item key, or a citekey. `file_page` (1-based, a position in the file) says where to
 * look first. Every indexed PDF of the paper is searched, the first one first. label_source says where the
 * PDF's page labels come from; for "file" (file positions) and "unpaginated", page_label, end_page_label, and
 * locator are null, so a file position is never cited as a printed page.
 */
export function verifyPassage(s: Stores, body: unknown): ApiAnswer {
  if (!isObject(body)) return bad("Send { item, text, file_page? }.");
  const key = typeof body.item === "string" ? body.item.trim() : "";
  const wanted = typeof body.text === "string" ? body.text.trim() : "";
  if (!key) return bad("Send the item: zotero:<library>/<key>, a Zotero item key, or a citekey.");
  if (!wanted) return bad("Send the text to verify.");
  if (wanted.length > MAX_QUOTE) return bad(`Quotes are limited to ${MAX_QUOTE} characters; this one has ${wanted.length}.`);
  const hint = body.file_page ?? undefined;
  if (hint !== undefined && !(Number.isInteger(hint) && (hint as number) >= 1)) return bad("file_page is a position in the file, from 1.");
  const page = hint === undefined ? undefined : (hint as number) - 1;

  const items = itemsFor(s, key);
  if (!items.length) return { status: 404, body: { error: "no-item" } };
  if (items.length > 1) return { status: 409, body: { error: "ambiguous", items: items.map((i) => ref(s, i)) } };
  const item = ref(s, items[0]);
  const pdfs = indexedPdfs(s.db, item.key);
  if (!pdfs.length) return { status: 404, body: { error: "no-text", item } };

  for (const pdf of pdfs) {
    const found = findIn(s.db, pdf.attachment_key, page, wanted);
    if (!found) continue;
    const anchor = anchorOf(s.db, item.library, item.key, pdf, found);
    // Where the PDF's text lost letters to ligatures, the quote's letters fill them back in: text is that
    // restored reading, and anchor.text stays the stored wording, which storing the anchor checks.
    const text = found.reading ?? anchor.text;
    const restored = found.reading ? {
      restored: {
        kind: "dropped-ligatures", letters: found.restored, stored_text: anchor.text,
        note: "The paper's PDF text drops letters set as ligatures (\"Te\" for \"The\", \"afer\" for \"after\"). text is the paper's wording with them put back from the quote; stored_text is the extracted text as it is.",
      },
    } : {};
    return {
      status: 200,
      body: {
        match: true, exact: wanted === text, text, ...restored, locator: locator(anchor.page_label, anchor.end_page_label),
        file_page: anchor.start_page + 1, end_file_page: anchor.end_page + 1, page_label: anchor.page_label, end_page_label: anchor.end_page_label,
        label_source: anchor.label_source, section: anchor.section, attachment: pdf.attachment_key, anchor, item,
      },
    };
  }
  return { status: 200, body: { match: false, closest: closest(s.db, pdfs, wanted), item } };
}

/** The anchor log's id: it changes only when the numbering starts again (a new data.db). */
function logId(data: DB): string {
  const id = getMeta(data, "anchor_log");
  if (id) return id;
  const fresh = randomUUID();
  setMeta(data, "anchor_log", fresh);
  return fresh;
}

function recordChange(data: DB, quoteId: number, kind: ChangeKind, status: string | null, anchor: Anchor | null, at: string): void {
  logId(data);
  data.prepare("INSERT INTO anchor_changes (quote_id, kind, status, anchor, at) VALUES (?, ?, ?, ?, ?)")
    .run(quoteId, kind, status, anchor ? JSON.stringify(anchor) : null, at);
}

function writeAnchor(data: DB, quoteId: number, a: Anchor, status: "verified" | "orphaned", at: string): void {
  data.prepare(`
    INSERT INTO anchors (quote_id, library, item_key, attachment_key, sha256, start_page, start_offset, end_page, end_offset, page_label, end_page_label,
      label_source, section, prefix, suffix, text, reading, status, created_at, updated_at)
    VALUES (@quote_id, @library, @item_key, @attachment, @sha256, @start_page, @start_offset, @end_page, @end_offset, @page_label, @end_page_label,
      @label_source, @section, @prefix, @suffix, @text, @reading, @status, @at, @at)
    ON CONFLICT (quote_id) DO UPDATE SET library = excluded.library, item_key = excluded.item_key, attachment_key = excluded.attachment_key,
      sha256 = excluded.sha256, start_page = excluded.start_page, start_offset = excluded.start_offset, end_page = excluded.end_page,
      end_offset = excluded.end_offset, page_label = excluded.page_label, end_page_label = excluded.end_page_label,
      label_source = excluded.label_source, section = excluded.section,
      prefix = excluded.prefix, suffix = excluded.suffix, text = excluded.text, reading = excluded.reading, status = excluded.status,
      updated_at = excluded.updated_at`)
    .run({
      quote_id: quoteId, library: a.zotero.library, item_key: a.zotero.key, attachment: a.attachment, sha256: a.sha256,
      start_page: a.start_page, start_offset: a.start_offset, end_page: a.end_page, end_offset: a.end_offset,
      page_label: a.page_label, end_page_label: a.end_page_label, label_source: a.label_source, section: a.section, prefix: a.prefix, suffix: a.suffix, text: a.text,
      reading: a.reading ?? null, status, at,
    });
}

const sameAnchor = (a: Anchor, b: Anchor) => JSON.stringify(a) === JSON.stringify(b);

/** The wording stored at an anchor's offsets now, assembled as locate() assembles it, with its context; null when the pages aren't there. */
function wordingAt(db: DB, attachment: string, a: { start_page: number; start_offset: number; end_page: number; end_offset: number }) {
  const pages = pagesOf(db, attachment, a.start_page, a.end_page);
  if (pages.length !== a.end_page - a.start_page + 1 || a.start_offset > pages[0].text.length || a.end_offset > pages[pages.length - 1].text.length) return null;
  return {
    text: joinedPageText(pages, a.start_offset, a.end_offset).trim(),
    prefix: pages[0].text.slice(Math.max(0, a.start_offset - CONTEXT), a.start_offset),
    suffix: pages[pages.length - 1].text.slice(a.end_offset, a.end_offset + CONTEXT),
  };
}

/**
 * POST /api/anchors { quote_id, anchor }: stores the anchor a verify returned, for a quote-mcp quote. It is
 * checked against the paper first: the same file, and the same wording at those offsets; otherwise 409
 * stale-anchor, and the caller verifies again. Storing the same anchor again changes nothing.
 */
export function storeAnchor(s: Stores, body: unknown): ApiAnswer {
  if (!isObject(body) || !isObject(body.anchor)) return bad("Send { quote_id, anchor }.");
  const quoteId = body.quote_id;
  if (!Number.isSafeInteger(quoteId) || (quoteId as number) < 1) return bad("quote_id is quote-mcp's id, a positive integer.");
  const a = body.anchor;
  const int = (k: string) => Number.isSafeInteger(a[k]) && (a[k] as number) >= 0;
  if (!isObject(a.zotero) || typeof a.zotero.library !== "string" || typeof a.zotero.key !== "string" || typeof a.attachment !== "string"
    || typeof a.text !== "string" || !a.text || !["start_page", "start_offset", "end_page", "end_offset"].every(int)
    || (a.end_page as number) < (a.start_page as number)) {
    return bad("The anchor is malformed: post it back as /api/verify returned it.");
  }
  const noItem: ApiAnswer = { status: 404, body: { error: "no-item" } };
  if (a.zotero.library !== s.config.zotero.library) return noItem;
  const item = s.db.prepare("SELECT key FROM items WHERE key = ? AND trashed = 0").pluck().get(a.zotero.key) as string | undefined;
  if (!item) return noItem;
  const pdf = indexedPdfs(s.db, item).find((p) => p.attachment_key === a.attachment);
  // A PDF no longer indexed (removed, replaced, or failing) is a stale anchor while the paper still has text.
  const stale: ApiAnswer = { status: 409, body: { error: "stale-anchor" } };
  if (!pdf) return indexedPdfs(s.db, item).length ? stale : { status: 404, body: { error: "no-text" } };
  if (a.sha256 !== pdf.sha256) return stale;
  const at = { start_page: a.start_page as number, start_offset: a.start_offset as number, end_page: a.end_page as number, end_offset: a.end_offset as number };
  const now_ = wordingAt(s.db, pdf.attachment_key, at);
  if (!now_ || now_.text !== a.text) return stale;
  // A reading must be the text with lost ligature letters put back, as verify gives it, and nothing else.
  let reading: string | undefined;
  if (a.reading !== undefined && a.reading !== null && a.reading !== now_.text) {
    if (typeof a.reading !== "string" || a.reading.length > MAX_QUOTE) return bad("The anchor's reading is malformed: post the anchor back as /api/verify returned it.");
    const restored = locate([{ page_index: 0, label: null, section_path: null, text: now_.text }], a.reading, { ligatures: true });
    if (!restored?.reading || restored.text !== now_.text) return bad("The anchor's reading isn't its text with ligature letters restored: post the anchor back as /api/verify returned it.");
    reading = a.reading;
  }
  const anchor = anchorOf(s.db, s.config.zotero.library, item, pdf, { ...at, text: now_.text, prefix: now_.prefix, suffix: now_.suffix, ...(reading ? { reading } : {}) });
  const id = quoteId as number;
  const existing = s.data.prepare("SELECT * FROM anchors WHERE quote_id = ?").get(id) as AnchorRow | undefined;
  const answer = { quote_id: id, status: "verified", anchor };
  if (existing && existing.status === "verified" && sameAnchor(fromRow(existing), anchor)) return { status: 200, body: answer };
  const when = now();
  s.data.transaction(() => {
    writeAnchor(s.data, id, anchor, "verified", when);
    recordChange(s.data, id, existing ? "replaced" : "stored", "verified", anchor, when);
  })();
  return existing ? { status: 200, body: { ...answer, replaced: true } } : { status: 201, body: answer };
}

/** DELETE /api/anchors/<quote_id>: the quote was deleted, or moved off this paper. */
export function deleteAnchor(s: Stores, quoteId: number): ApiAnswer {
  const at = now();
  const deleted = s.data.transaction(() => {
    if (!s.data.prepare("DELETE FROM anchors WHERE quote_id = ?").run(quoteId).changes) return false;
    recordChange(s.data, quoteId, "deleted", null, null, at);
    return true;
  })();
  return deleted ? { status: 204 } : { status: 404, body: { error: "no-anchor" } };
}

/** GET /api/anchors/changes?since=N: changes after N, oldest first, a page at a time. */
export function anchorChanges(s: Stores, since: string | null, limit = 500): ApiAnswer {
  const after = since === null || since === "" ? 0 : Number(since);
  if (!Number.isSafeInteger(after) || after < 0) return bad("since is a change number from 0.");
  const log = logId(s.data);
  const rows = s.data.prepare("SELECT * FROM anchor_changes WHERE seq > ? ORDER BY seq LIMIT ?").all(after, limit) as
    { seq: number; quote_id: number; kind: ChangeKind; status: string | null; anchor: string | null; at: string }[];
  const last = rows.length ? rows[rows.length - 1].seq : ((s.data.prepare("SELECT MAX(seq) FROM anchor_changes").pluck().get() as number | null) ?? 0);
  return { status: 200, body: { log, changes: rows.map((r) => ({ ...r, anchor: r.anchor ? (JSON.parse(r.anchor) as Anchor) : null })), last } };
}

/**
 * After a refresh or a page-label pin: each anchor still at its place keeps it, with its page labels, label_source, and section
 * brought up to date. One whose words moved (a replaced file, or a new extractor) is found again by its wording,
 * near the old place, then anywhere in its PDF, then in the paper's other PDFs; one that isn't is orphaned, and
 * tried again when its PDF changes. Each outcome is a change quote-mcp follows.
 */
export function reanchorAnchors(db: DB, data: DB): { reanchored: number; orphaned: number; found: number } {
  const counts = { reanchored: 0, orphaned: 0, found: 0 };
  // An orphaned anchor keeps its last place, but takes its file's label_source (an anchor from before data schema 5
  // has none), and loses labels that aren't printed numbering. Quietly: the feed announces an orphan only once.
  const backfill = data.prepare("UPDATE anchors SET label_source = ?, page_label = ?, end_page_label = ? WHERE quote_id = ?");
  const orphanLabels = (r: AnchorRow, pdf: PdfRow) => {
    const labels = [pdf.label_source, labelToSend(r.page_label, pdf.label_source), labelToSend(r.end_page_label, pdf.label_source)] as const;
    if (labels[0] !== r.label_source || labels[1] !== r.page_label || labels[2] !== r.end_page_label) backfill.run(...labels, r.quote_id);
  };
  for (const r of data.prepare("SELECT * FROM anchors ORDER BY quote_id").all() as AnchorRow[]) {
    const trashed = db.prepare("SELECT trashed FROM items WHERE key = ?").pluck().get(r.item_key) as number | undefined;
    const pdfs = trashed === 0 ? indexedPdfs(db, r.item_key) : [];
    const own = pdfs.find((p) => p.attachment_key === r.attachment_key);
    if (r.status === "orphaned" && own && own.sha256 === r.sha256) {
      orphanLabels(r, own);
      continue;
    }
    if (r.status === "verified" && own && own.sha256 === r.sha256) {
      const there = wordingAt(db, own.attachment_key, r);
      if (there && there.text === r.text) {
        const anchor = anchorOf(db, r.library, r.item_key, own, {
          start_page: r.start_page, start_offset: r.start_offset, end_page: r.end_page, end_offset: r.end_offset,
          text: r.text, prefix: there.prefix, suffix: there.suffix, ...(r.reading ? { reading: r.reading } : {}),
        });
        if (sameAnchor(fromRow(r), anchor)) continue;
        const at = now();
        data.transaction(() => {
          writeAnchor(data, r.quote_id, anchor, "verified", at);
          recordChange(data, r.quote_id, "reanchored", "verified", anchor, at);
        })();
        counts.reanchored++;
        continue;
      }
    }
    if (r.status === "orphaned" && !pdfs.length) continue;
    // Its own pages first, so words a paper repeats keep the place they had; then nearby, then the whole file,
    // then the paper's other PDFs. The stored wording first; then the printed reading, which a clean file has.
    const search = (needle: string) => {
      const ranges = (pdf: PdfRow): [number, number][] => pdf === own
        ? [[r.start_page, r.end_page], [r.start_page - 10, r.end_page + 10], [0, pdf.page_count - 1]]
        : [[0, pdf.page_count - 1]];
      for (const pdf of [...(own ? [own] : []), ...pdfs.filter((p) => p !== own)]) {
        for (const [from, to] of ranges(pdf)) {
          const hit = locate(pagesOf(db, pdf.attachment_key, from, to), needle, { ligatures: true });
          if (hit) return { pdf, hit };
        }
      }
      return null;
    };
    const byText = search(r.text);
    const found = byText ? { ...byText, hit: { ...byText.hit, ...(r.reading ? { reading: r.reading } : {}) } } : r.reading ? search(r.reading) : null;
    const at = now();
    data.transaction(() => {
      if (found) {
        const anchor = anchorOf(db, r.library, r.item_key, found.pdf, found.hit);
        writeAnchor(data, r.quote_id, anchor, "verified", at);
        const kind = r.status === "orphaned" ? "found" : "reanchored";
        recordChange(data, r.quote_id, kind, "verified", anchor, at);
        counts[kind]++;
      } else {
        // Remember which file it failed against, so the next refresh doesn't search the same file again.
        data.prepare("UPDATE anchors SET status = 'orphaned', sha256 = ?, updated_at = ? WHERE quote_id = ?").run(own?.sha256 ?? null, at, r.quote_id);
        if (own) orphanLabels(r, own);
        if (r.status !== "orphaned") {
          recordChange(data, r.quote_id, "orphaned", "orphaned", fromRow(r), at);
          counts.orphaned++;
        }
      }
    })();
  }
  return counts;
}

/**
 * GET /api/papers/items: quote-mcp's list of the papers with text here, so add_quote sends a Zotero item's
 * quotes to papers-mcp when it is listed, with an ETag. `sha256` and `indexed_at` are the first PDF's, the one
 * verify searches first; `pdfs` lists them all.
 */
export function itemsFeed(s: Stores): { body: string; etag: string } {
  const rows = s.db.prepare(`SELECT i.key, i.citekey, f.attachment_key, f.sha256, f.indexed_at
    FROM files f JOIN attachments a ON a.key = f.attachment_key JOIN items i ON i.key = a.parent_key
    WHERE f.status = 'indexed' AND i.trashed = 0 AND a.trashed = 0 ORDER BY i.key, a.date_added, a.key`).all() as
    { key: string; citekey: string | null; attachment_key: string; sha256: string | null; indexed_at: string }[];
  const items = new Map<string, { library: string; key: string; citekey: string | null; indexed_at: string; sha256: string | null; pdfs: { attachment: string; sha256: string | null; indexed_at: string }[] }>();
  for (const r of rows) {
    const pdf = { attachment: r.attachment_key, sha256: r.sha256, indexed_at: r.indexed_at };
    const item = items.get(r.key);
    if (item) item.pdfs.push(pdf);
    else items.set(r.key, { library: s.config.zotero.library, key: r.key, citekey: r.citekey, indexed_at: r.indexed_at, sha256: r.sha256, pdfs: [pdf] });
  }
  const body = JSON.stringify({ version: 1, items: [...items.values()] });
  return { body, etag: `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"` };
}
