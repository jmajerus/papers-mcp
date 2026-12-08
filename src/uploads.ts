import { paperText } from "./web/layout.js";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, createWriteStream, existsSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import type { Readable } from "node:stream";
import { type DB, getMeta, now, setMeta } from "./db.js";
import { sha256 } from "./indexer.js";
import { citekeyFor, citekeyForItem, cslOf, cslOfItem, pdfFileName } from "./citekeys.js";
import { libraryMatch } from "./intake.js";
import { LookupError, type Metadata, lookupArxiv, lookupDoi, normalizeDoi, searchReference } from "./lookup.js";
import { type ItemRow, type Stores, ToolError } from "./papers.js";
import { extractPdf } from "./pdf.js";
import { type Call as ZoteroCall, filingOf, preparedCalls, sendState } from "./zoteroMcp.js";

/**
 * The upload-paper folder (PLAN.md, Intake, route 4): PDFs the owner put there are papers by the owner's say-so,
 * so nothing guesses paper or book. Each refresh scans what's new (by path, size, and time), reading the PDF's
 * DOI or arXiv id from its first pages; file_uploads looks each up and prepares the zotero-mcp calls for the owner
 * to approve, as the Calibre migration does. papers-mcp only adds files to the folder (the intake page's upload,
 * saveUpload) and never moves or deletes one: a file is filed when an indexed Zotero PDF has its SHA-256, and
 * clearing the folder stays the owner's.
 *
 * zotero-mcp downloads a file from GET /api/uploads/<sha256>.pdf on the LAN, named in ZOTERO_ATTACH_ALLOWED_HOSTS.
 */

export type UploadState = "add" | "attach" | "confirm" | "match" | "prepared" | "sending" | "stalled" | "sent" | "filed" | "in_zotero" | "skipped" | "unreadable";

export interface UploadRow {
  path: string; size: number; mtime: number; sha256: string; page_count: number | null; title: string | null;
  dois: string; arxiv: string; first_page: string | null; error: string | null; scanned_at: string;
}

type Call = ZoteroCall;

const ident = (sha: string) => `upload:${sha}`;
export const uploadIdent = ident;
const DOI = /\b(10\.\d{4,9}\/[^\s"'<>(){}[\]]+)/gi;
/** arXiv ids as printed: new style (2101.00001) and old (hep-th/9901001, math.AG/0101001). */
const ARXIV = /\barXiv:\s*(\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?/gi;

/** DOIs and arXiv ids printed on these pages, with the 1-based page each was first found on. */
export function identifiersIn(pages: { page: number; text: string }[]) {
  const dois = new Map<string, number>();
  const arxiv = new Map<string, number>();
  for (const p of pages) {
    // A DOI broken across a line: only where the break is plainly inside it, right after its "/" or after a
    // hyphen. A DOI that ends a line is otherwise taken as complete, not run into the next line's first word.
    const text = p.text.replace(/(10\.\d{4,9}\/)\n(\S)/g, "$1$2").replace(/(10\.\d{4,9}\/\S*)-\n(\S)/g, "$1$2");
    for (const m of text.matchAll(DOI)) {
      const doi = normalizeDoi(m[1].replace(/[.,;:]+$/, ""));
      if (doi && !dois.has(doi.toLowerCase())) dois.set(doi.toLowerCase(), p.page);
    }
    for (const m of text.matchAll(ARXIV)) if (!arxiv.has(m[1])) arxiv.set(m[1], p.page);
  }
  return { dois: [...dois].map(([doi, page]) => ({ doi, page })), arxiv: [...arxiv].map(([id, page]) => ({ id, page })) };
}

const words = (t: string) => t.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 3);

/** Whether a looked-up title is printed on the paper's first page: most of its longer words are there. */
export function titleOnPage(title: string, page: string): boolean {
  const want = [...new Set(words(title))];
  if (!want.length) return false;
  const have = new Set(words(page));
  return want.filter((w) => have.has(w)).length / want.length >= 0.8;
}

function walk(root: string, out: string[] = [], depth = 0): string[] {
  if (depth > 4) return out;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name.startsWith("#")) continue;
    const full = join(root, entry.name);
    if (entry.isDirectory()) walk(full, out, depth + 1);
    else if (entry.isFile() && entry.name.toLowerCase().endsWith(".pdf")) out.push(full);
  }
  return out;
}

const MAX_BYTES = 200 * 1024 * 1024;

/** Scans the folder: new or changed PDFs are read, gone ones dropped. Returns how many were read, or why it couldn't scan. */
export async function scanUploads(s: Stores, log: (text: string) => void = () => {}, fresh: string[] = []): Promise<{ scanned: number; error?: string }> {
  const root = s.config.uploadDir;
  if (!root) {
    // Turned off: what an earlier scan listed goes, since none of it can be served now.
    s.db.prepare("DELETE FROM upload_files").run();
    setMeta(s.db, "uploads_error", null);
    return { scanned: 0 };
  }
  // Recorded here, so filing and the intake page know the listed files can't be served until it's back.
  const fail = (error: string) => { setMeta(s.db, "uploads_error", error); return { scanned: 0, error }; };
  if (!existsSync(root)) return fail(`${root} isn't mounted`);
  let paths: string[];
  try {
    paths = walk(root);
  } catch (error) {
    return fail(`${root} can't be read: ${(error as Error).message}`);
  }
  setMeta(s.db, "uploads_error", null);
  const known = new Map((s.db.prepare("SELECT path, size, mtime FROM upload_files").all() as { path: string; size: number; mtime: number }[]).map((r) => [r.path, r]));
  const seen = new Set<string>();
  let scanned = 0;
  for (const full of paths) {
    const path = relative(root, full);
    seen.add(path);
    let st;
    try { st = statSync(full); } catch { continue; }
    const before = known.get(path);
    if (before && before.size === st.size && before.mtime === Math.floor(st.mtimeMs)) continue;
    // A file still being copied in changes size between scans; it's read once it has settled.
    // A file uploaded through the intake page (fresh) is whole already.
    if (Date.now() - st.mtimeMs < 60_000 && !fresh.includes(path)) continue;
    const row: Omit<UploadRow, "scanned_at"> = { path, size: st.size, mtime: Math.floor(st.mtimeMs), sha256: "", page_count: null, title: null, dois: "[]", arxiv: "[]", first_page: null, error: null };
    try {
      if (st.size > MAX_BYTES) throw new Error(`larger than ${MAX_BYTES / 1024 / 1024} MB`);
      const bytes = new Uint8Array(readFileSync(full));
      row.sha256 = sha256(bytes);
      const doc = await extractPdf(bytes);
      // Running heads and footers are where journals often print the DOI.
      const pages = doc.pages.map((p, i) => ({ page: i + 1, text: [...(p.margins ?? []), ...p.paragraphs].join("\n") }));
      const first = [...pages.slice(0, 3), ...(pages.length > 3 ? [pages[pages.length - 1]] : [])];
      const ids = identifiersIn(first);
      row.page_count = pages.length;
      row.dois = JSON.stringify(ids.dois);
      row.arxiv = JSON.stringify(ids.arxiv);
      row.first_page = pages[0]?.text.slice(0, 4000) ?? null;
    } catch (error) {
      row.error = (error as Error).message;
      if (!row.sha256) row.sha256 = `unread:${path}`;
    }
    s.db.prepare(`INSERT OR REPLACE INTO upload_files (path, size, mtime, sha256, page_count, title, dois, arxiv, first_page, error, scanned_at)
      VALUES (@path, @size, @mtime, @sha256, @page_count, @title, @dois, @arxiv, @first_page, @error, @scanned_at)`).run({ ...row, scanned_at: now() });
    scanned++;
    log(`upload-paper: read ${path}\n`);
  }
  for (const path of known.keys()) if (!seen.has(path)) s.db.prepare("DELETE FROM upload_files WHERE path = ?").run(path);
  setMeta(s.db, "uploads_scanned_at", now());
  return { scanned };
}

/**
 * A file in the folder with these bytes, scanned or not: only files of the same size are compared, by the hash the
 * scan stored when the file is unchanged since, else by hashing it now.
 */
function sameFileIn(s: Stores, root: string, size: number, sha: string): string | null {
  const known = s.db.prepare("SELECT sha256 FROM upload_files WHERE path = ? AND size = ? AND mtime = ?").pluck();
  for (const full of walk(root)) {
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.size !== size) continue;
    const path = relative(root, full);
    const stored = known.get(path, st.size, Math.floor(st.mtimeMs)) as string | undefined;
    if ((stored ?? sha256(new Uint8Array(readFileSync(full)))) === sha) return path;
  }
  return null;
}

/** A browser's file name made safe for the folder: no path, no leading dot or # (the scan skips those), ".pdf". */
export function uploadName(name: string): string {
  const base = basename(name.replace(/\\/g, "/")).replace(/[\u0000-\u001f\u007f/]/g, "").replace(/^[.#\s]+/, "").trim();
  const stem = base.replace(/\.pdf$/i, "").slice(0, 150).trim() || "upload";
  return `${stem}.pdf`;
}

/**
 * The intake page's upload: a PDF from the browser, saved into the upload-paper folder and scanned at once. It is
 * written to a hidden part file first and renamed into place once whole and checked, so the scan never sees half
 * a file. The same file already in the folder isn't saved twice; a name already taken gets " (2)".
 */
export async function saveUpload(s: Stores, name: string, body: Readable): Promise<{ path: string | null; message: string }> {
  const root = s.config.uploadDir;
  if (!root) throw new ToolError("The upload-paper folder is off (PAPERS_UPLOAD_DIR).");
  if (!existsSync(root)) throw new ToolError(`${root} isn't mounted.`);
  const file = uploadName(name);
  const part = join(root, `.upload-${randomBytes(6).toString("hex")}.part`);
  const hash = createHash("sha256");
  let size = 0;
  let head = Buffer.alloc(0);
  try {
    await new Promise<void>((resolve, reject) => {
      const out = createWriteStream(part, { flags: "wx" });
      out.on("error", reject);
      out.on("finish", resolve);
      body.on("error", reject);
      body.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BYTES) { body.destroy(); out.destroy(); reject(new ToolError(`${file} is larger than ${MAX_BYTES / 1024 / 1024} MB.`)); return; }
        if (head.length < 5) head = Buffer.concat([head, chunk.subarray(0, 5)]);
        hash.update(chunk);
        if (!out.write(chunk)) { body.pause(); out.once("drain", () => body.resume()); }
      });
      body.on("end", () => out.end());
    });
    if (!head.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw new ToolError(`${file} isn't a PDF.`);
    const sha = hash.digest("hex");
    // From here to the rename nothing waits, so two uploads at once can't both pass the check or take one name.
    const same = sameFileIn(s, root, size, sha);
    if (same) { rmSync(part, { force: true }); return { path: same, message: `${file} is in the folder already, as ${same}.` }; }
    const held = holder(s.db, sha);
    if (held) { rmSync(part, { force: true }); return { path: null, message: `${file} is already a Zotero PDF, of ${held.citekey ? `${held.citekey} (${held.title})` : paperText(held)}.` }; }
    // The name is taken by creating it exclusively, then the whole file replaces that empty placeholder.
    let target = file;
    for (let n = 2; ; n++) {
      try {
        closeSync(openSync(join(root, target), "wx"));
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        target = file.replace(/\.pdf$/, ` (${n}).pdf`);
      }
    }
    renameSync(part, join(root, target));
    await scanUploads(s, () => {}, [target]);
    return { path: target, message: `Uploaded ${target}.` };
  } catch (error) {
    rmSync(part, { force: true });
    throw error;
  }
}

export const uploadUrl = (s: Stores, sha: string) => `${s.config.selfUrl}/api/uploads/${sha}.pdf`;

/** The file to serve for GET /api/uploads/<sha256>.pdf, checked again against its hash; null when there's none. */
export function uploadFile(s: Stores, sha: string): Uint8Array | null {
  if (!s.config.uploadDir || !/^[0-9a-f]{64}$/.test(sha)) return null;
  const row = s.db.prepare("SELECT path FROM upload_files WHERE sha256 = ? AND error IS NULL LIMIT 1").get(sha) as { path: string } | undefined;
  if (!row) return null;
  try {
    const bytes = new Uint8Array(readFileSync(join(s.config.uploadDir, row.path)));
    return sha256(bytes) === sha ? bytes : null;
  } catch {
    return null;
  }
}

interface IntakeRow { status: string; title: string | null; doi: string | null; item_key: string | null; detail: string | null; updated_at: string }
const intakeRow = (s: Stores, sha: string) => s.data.prepare("SELECT status, title, doi, item_key, detail, updated_at FROM intake WHERE ident = ?").get(ident(sha)) as IntakeRow | undefined;

function record(s: Stores, u: UploadRow, row: { status: string; title?: string | null; item_key?: string | null; doi?: string | null; detail?: unknown }, by?: string): void {
  const t = now();
  s.data.prepare(`INSERT INTO intake (ident, input, status, title, doi, item_key, detail, updated_by, created_at, updated_at)
    VALUES (@ident, @input, @status, @title, @doi, @item_key, @detail, @by, @t, @t)
    ON CONFLICT (ident) DO UPDATE SET input = excluded.input, status = excluded.status, title = COALESCE(excluded.title, title), doi = COALESCE(excluded.doi, doi),
      item_key = COALESCE(excluded.item_key, item_key), detail = excluded.detail, updated_by = excluded.updated_by, updated_at = excluded.updated_at`).run({
    ident: ident(u.sha256), input: u.path, status: row.status, title: row.title ?? u.title ?? basename(u.path), doi: row.doi ?? null, item_key: row.item_key ?? null,
    detail: row.detail === undefined ? null : JSON.stringify(row.detail), by: by ?? null, t,
  });
}

const ITEM_COLUMNS = "key, item_type, title, creators, year, venue, doi, citekey, pages, trashed";

/** The Zotero paper already holding this very file (an indexed PDF with its hash), if any. */
function holder(db: DB, sha: string): ItemRow | undefined {
  return db.prepare(`SELECT ${ITEM_COLUMNS.split(", ").map((c) => `i.${c}`).join(", ")} FROM files f JOIN attachments a ON a.key = f.attachment_key
    JOIN items i ON i.key = a.parent_key WHERE f.sha256 = ? AND f.status = 'indexed' AND a.trashed = 0 AND i.trashed = 0 LIMIT 1`).get(sha) as ItemRow | undefined;
}

const hasPdf = (db: DB, key: string) => Boolean(db.prepare(`SELECT 1 FROM attachments WHERE parent_key = ? AND trashed = 0 AND content_type = 'application/pdf'
  AND link_mode IN ('imported_file', 'imported_url') LIMIT 1`).get(key));

/** The identifier to file by: a DOI on the first pages, else an arXiv id there; the last page's are references. */
export function uploadIdentifier(u: UploadRow): { kind: "doi"; doi: string } | { kind: "arxiv"; arxiv: string } | null {
  // The last page holds references, so its identifiers never count, however short the file; a one-page file's
  // only page is its first.
  const early = (page: number) => page <= 3 && (u.page_count === null || u.page_count === 1 || page < u.page_count);
  const doi = (JSON.parse(u.dois) as { doi: string; page: number }[]).find((d) => early(d.page));
  if (doi) return { kind: "doi", doi: doi.doi };
  const arxiv = (JSON.parse(u.arxiv) as { id: string; page: number }[]).find((a) => early(a.page));
  return arxiv ? { kind: "arxiv", arxiv: arxiv.id } : null;
}

export function uploadState(s: Stores, u: UploadRow): { state: UploadState; item?: ItemRow } {
  if (u.error) return { state: "unreadable" };
  const held = holder(s.db, u.sha256);
  if (held) return { state: "filed", item: held };
  const row = intakeRow(s, u.sha256);
  if (row?.status === "skipped") return { state: "skipped" };
  const send = row ? sendState(row) : null;
  if (send) return { state: send };
  if (row?.status === "prepared") return { state: "prepared" };
  if (row?.status === "sent") return { state: "sent" };
  if (row?.status === "confirm" || row?.status === "not_found") return { state: "confirm" };
  const id = uploadIdentifier(u);
  // A guide only: filing looks the identifier up and checks the title before attaching anything.
  const item = id ? libraryMatch(s, id.kind === "doi" ? { doi: id.doi } : { arxiv: id.arxiv }) ?? undefined : undefined;
  if (item) return { state: hasPdf(s.db, item.key) ? "in_zotero" : "attach", item };
  return { state: id ? "add" : "match" };
}

const rows = (db: DB) => db.prepare("SELECT * FROM upload_files ORDER BY path").all() as UploadRow[];

function upload(s: Stores, ref: string): UploadRow {
  const r = ref.trim();
  const found = (s.db.prepare("SELECT * FROM upload_files WHERE sha256 = ? OR path = ?").all(r, r) as UploadRow[]);
  if (!found.length) throw new ToolError(`${ref} isn't a file in the upload-paper folder. upload_worklist lists them, by path and sha256.`);
  return found[0];
}

/** upload_worklist: the PDFs in the upload-paper folder, by where each stands. */
export function uploadWorklist(s: Stores, args: { state?: UploadState; limit?: number } = {}) {
  const list = rows(s.db).map((u) => {
    const st = uploadState(s, u);
    const id = uploadIdentifier(u);
    const row = intakeRow(s, u.sha256);
    return {
      path: u.path, sha256: u.sha256, pages: u.page_count, title: u.title, state: st.state,
      identifier: id ? (id.kind === "doi" ? `doi:${id.doi}` : `arXiv:${id.arxiv}`) : null,
      ...(st.item ? { paper: st.item.key, citekey: st.item.citekey, zotero_title: st.item.title } : {}),
      ...(u.error ? { error: u.error } : {}),
      ...(st.state === "confirm" && row?.detail ? { candidates: (JSON.parse(row.detail) as Metadata[]).slice(0, 6).map((m) => ({ doi: m.doi, title: m.title, year: m.year, authors: m.authors.slice(0, 2), venue: m.venue })) } : {}),
      ...(["prepared", "sending", "stalled", "sent"].includes(st.state) && row ? { filing: filingOf(row) } : {}),
      size: u.size,
    };
  });
  const counts: Record<string, number> = {};
  for (const r of list) counts[r.state] = (counts[r.state] ?? 0) + 1;
  return {
    folder: s.config.uploadDir ?? "off (PAPERS_UPLOAD_DIR)", scanned_at: getMeta(s.db, "uploads_scanned_at") ?? null, error: getMeta(s.db, "uploads_error") ?? null,
    total: list.length, counts, files: (args.state ? list.filter((r) => r.state === args.state) : list).slice(0, args.limit ?? 50),
    next: "file_uploads with a batch of paths or sha256s prepares the zotero-mcp calls for the owner to approve; doi confirms one file's match; skip takes files off the list. Clearing the folder is the owner's.",
  };
}

/**
 * What to search Crossref by for a file with no usable identifier: its name, when the owner named it like a
 * citation ("Charles Taylor — What's Wrong with Negative Liberty.pdf"), then the first page's opening lines.
 * A scanned chapter's first page is often the book's title page, so the name usually says more.
 */
export function searchQueries(u: Pick<UploadRow, "path" | "first_page">): string[] {
  const name = basename(u.path).replace(/\.pdf$/i, "").replace(/[_]+/g, " ").replace(/\s+[—–-]\s+/g, " ").replace(/\s+/g, " ").trim();
  const words = name.match(/\p{L}{3,}/gu) ?? [];
  const named = words.length >= 3 && !/^(scan|img|document|download|file|untitled)\b/i.test(name) ? [name] : [];
  const lines = (u.first_page ?? "").split("\n").map((l) => l.trim())
    .filter((l) => l.length > 3 && !/^(doi|https?:|©|copyright)/i.test(l) && (l.match(/\p{L}/gu) ?? []).length / l.length > 0.7)
    .slice(0, 6).join(" ").slice(0, 300);
  return [...named, ...(lines ? [lines] : [])];
}

export interface UploadFileArgs { files: string[]; doi?: string; skip?: boolean; reason?: string; collection?: string }

/**
 * file_uploads: the zotero-mcp calls that file a batch of uploaded PDFs, for an agent to make once the owner
 * approves. A file whose DOI or arXiv id names a record whose title is printed on its first page is added with
 * the file as its PDF, or attached to the paper Zotero already has without one; any other waits for a person.
 */
export async function fileUploads(s: Stores, args: UploadFileArgs, by?: string) {
  const unread = getMeta(s.db, "uploads_error");
  if (unread && !args.skip) throw new ToolError(`The upload-paper folder can't be read now (${unread}), so zotero-mcp couldn't fetch the files. Try again once it's back.`);
  const collection = args.collection?.trim() || s.config.stagingCollection;
  const list = [...new Map(args.files.map((f) => upload(s, f)).map((u) => [u.sha256, u])).values()];
  if (args.doi && list.length !== 1) throw new ToolError("doi confirms one file's match: pass a single file with it.");
  const config = { contactEmail: s.config.contactEmail };
  const results: Record<string, unknown>[] = [];
  const batch: { path: string; calls: Call[] }[] = [];
  for (const u of list) {
    const base = { path: u.path, sha256: u.sha256 };
    const st = uploadState(s, u);
    // A filing under way or done isn't skipped (a stale tick on the page, or an agent's old list): it stays as it is.
    if (args.skip) {
      if (["sending", "stalled", "sent", "filed"].includes(st.state)) { results.push({ ...base, action: st.state, note: "Not skipped: its filing is under way or done." }); continue; }
      record(s, u, { status: "skipped", detail: args.reason ? { reason: args.reason } : undefined }, by);
      results.push({ ...base, action: "skipped" });
      continue;
    }
    if (st.state === "sending") { results.push({ ...base, action: "sending", note: "Being filed from the intake page now: nothing to prepare." }); continue; }
    if (st.state === "stalled") { results.push({ ...base, action: "stalled", note: "Its send from the intake page was cut off mid-call, so Zotero may have it already. A person checks Zotero, then retries it or marks it sent on the intake page." }); continue; }
    if (st.state === "unreadable") { results.push({ ...base, action: "unreadable", note: u.error }); continue; }
    if (st.state === "filed") { results.push({ ...base, action: "filed", paper: st.item!.key, note: "This very file is already a Zotero PDF, indexed here." }); continue; }
    // Sent: its calls were made. It shows as filed once a refresh indexes its PDF; nothing is prepared again.
    if (st.state === "sent") {
      const row = intakeRow(s, u.sha256);
      results.push({ ...base, action: "sent", ...(row?.item_key ? { paper: row.item_key } : {}), note: "Sent to Zotero already: it shows as filed once a refresh indexes its PDF." });
      continue;
    }
    // Prepared already: the same calls again, not a second set, so a retry can't add the paper twice. doi redoes it,
    // unless some of its calls have been made.
    if (st.state === "prepared" && (!args.doi || preparedCalls(intakeRow(s, u.sha256)?.detail ?? null).started)) {
      const row = intakeRow(s, u.sha256);
      const { calls } = preparedCalls(row?.detail ?? null);
      batch.push({ path: u.path, calls });
      results.push({ ...base, action: "prepared", ...(row?.item_key ? { paper: row.item_key } : {}), note: "Prepared earlier: these are the same calls. Once they're made, the next refresh shows the file as filed." });
      continue;
    }
    // Every file is looked up and its title checked, even one whose identifier Zotero has: a mis-read DOI
    // mustn't attach the file to the wrong paper.
    const id = args.doi ? { kind: "doi" as const, doi: normalizeDoi(args.doi) ?? args.doi } : uploadIdentifier(u);
    let metadata: Metadata | null = null;
    let journalDoi: string | null = null;
    try {
      if (id?.kind === "doi") metadata = await lookupDoi(id.doi, config);
      else if (id?.kind === "arxiv") {
        const found = await lookupArxiv(id.arxiv, config);
        metadata = found?.metadata ?? null;
        journalDoi = found?.journal_doi ?? null;
      }
    } catch (error) {
      if (!(error instanceof LookupError)) throw error;
      results.push({ ...base, action: "error", note: `The lookup failed (${error.message}); try again later.` });
      continue;
    }
    if (!metadata || (!args.doi && !titleOnPage(metadata.title, u.first_page ?? ""))) {
      const found: Metadata[] = [];
      for (const query of searchQueries(u)) {
        // The top three of each search, so one query's misses don't crowd out the other's hit.
        try { found.push(...(await searchReference(query, config)).slice(0, 3)); } catch (error) { if (!(error instanceof LookupError)) throw error; }
      }
      const options = [...new Map([...(metadata ? [metadata] : []), ...found].map((m) => [m.doi, m])).values()].slice(0, 6);
      record(s, u, { status: options.length ? "confirm" : "not_found", detail: options }, by);
      results.push({
        ...base, action: "confirm",
        note: metadata ? `${id!.kind === "doi" ? `DOI ${id!.doi}` : "Its arXiv id"} names "${metadata.title}", which isn't printed on the file's first page. A person confirms the right one (pass its DOI as doi).`
          : id ? `No record for its ${id.kind}. A person confirms a match (pass its DOI as doi).` : "No DOI or arXiv id on its first pages. A person confirms a match (pass its DOI as doi).",
        candidates: options.map((o) => ({ doi: o.doi, title: o.title, authors: o.authors.slice(0, 3), year: o.year, venue: o.venue })),
      });
      continue;
    }
    // The owner put it in upload-paper, so a lookup that calls it a book doesn't overrule that; the title check
    // above is the safeguard. A preprint published since is filed as the published version, as file_paper does.
    const doi = journalDoi ?? metadata.doi;
    const existing = libraryMatch(s, { doi, arxiv: id?.kind === "arxiv" ? id.arxiv : metadata.arxiv }) ?? undefined;
    if (existing) {
      if (hasPdf(s.db, existing.key)) { results.push({ ...base, action: "in_zotero", paper: existing.key, citekey: existing.citekey }); continue; }
      const cite = citekeyForItem(s, existing);
      const attach: Call[] = [{ tool: "zotero_attach_file", arguments: { item_key: existing.key, url: uploadUrl(s, u.sha256), filename: pdfFileName(cslOfItem(s, existing)) } }, ...(cite ? [cite.call] : [])];
      record(s, u, { status: "prepared", title: metadata.title, item_key: existing.key, doi, detail: attach }, by);
      batch.push({ path: u.path, calls: attach });
      results.push({ ...base, action: "attach", paper: existing.key, citekey: existing.citekey ?? cite?.key ?? null, zotero_title: existing.title });
      continue;
    }
    const source = doi ? { source: doi, source_type: "doi" } : { source: `https://arxiv.org/abs/${(id as { arxiv: string }).arxiv}`, source_type: "url" };
    const calls: Call[] = [
      { tool: "zotero_add_item", arguments: { ...source, collections: [collection], create_missing_collections: true, if_exists: "file", attach_mode: "none" } },
      { tool: "zotero_attach_file", arguments: { item_key: "<the key zotero_add_item returned>", url: uploadUrl(s, u.sha256), filename: pdfFileName(cslOf(metadata, metadata.source)) } },
    ];
    const cite = citekeyFor(s, metadata);
    if (cite) calls.push(cite.call);
    record(s, u, { status: "prepared", title: metadata.title, doi, detail: calls }, by);
    batch.push({ path: u.path, calls });
    results.push({ ...base, action: "add", zotero_title: metadata.title, authors: metadata.authors.slice(0, 3), year: metadata.year, venue: metadata.venue, doi, ...(cite ? { citekey: cite.key } : {}) });
  }
  return {
    collection, files: results, batch,
    then: batch.length
      ? "Show the owner the batch; once approved, make each file's calls in order with zotero-mcp, putting the key zotero_add_item returned in place of \"<the key zotero_add_item returned>\"; if zotero_add_item says the item was already in the library, skip the calls marked when: \"added\" (they set the citekey papers-mcp minted, and an existing item keeps its own). zotero-mcp downloads each file from papers-mcp. A file counts as filed once its PDF is indexed here (the refresh tool does it at once); then the owner can clear it from the folder."
      : "Nothing to file in this batch.",
  };
}
