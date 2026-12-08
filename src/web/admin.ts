import { intakePage, intakeWorklist } from "../intake.js";
import { type Stores, papersStatus } from "../papers.js";
import { esc, frame, num, paperName } from "./layout.js";
import { INTAKE_CSS, INTAKE_SCRIPT, uploadSection } from "./intakeForms.js";
import { collectionChoices } from "./reading.js";

/**
 * The admin pages, on the main port (the LAN, or Cloudflare Access through the tunnel): everything papers-mcp
 * knows, for a person. They read the index and data.db; the intake page's upload-paper and Calibre forms file
 * through zotero-mcp (src/web/intakeForms.ts).
 *
 *   /admin           the dashboard: counts, the last sync and index, errors, intake, the public catalogue, and a
 *                    "Sync with Zotero now" button (POST /admin/refresh, src/server.ts)
 *   /admin/papers    every paper with its PDFs' state, page-label source, and problems; filters by collection,
 *                    year, and journal; sorts by citekey, title, year, journal, or date added; groups by journal;
 *                    links to each paper's page and the Reader (src/web/reading.ts)
 *   /admin/upload    the upload box and the upload-paper folder's files (src/web/intakeForms.ts)
 *   /admin/journals, /collections, /citekeys, /health   the library's pages (src/web/library.ts)
 *   /admin/quotes    the quotes anchored here (src/web/quotes.ts)
 *   /admin/changes, /sync   what changed, and each refresh (src/web/history.ts)
 *   /admin/about     version, settings, and the services papers-mcp uses (src/web/about.ts)
 *   /admin/intake    the intake worklist (what intake_worklist returns), and the forms that file PDFs from the
 *                    upload-paper folder and Calibre (POST /admin/intake/uploads and /admin/intake/calibre)
 */

export interface AdminContext { who?: string; publicUrl?: string | null; publicPapers?: number | null; publicBuiltAt?: string | null; publicLevel: string }

const NAV: [string, string][] = [
  ["Dashboard", "/admin"], ["Papers", "/admin/papers"], ["Journals", "/admin/journals"], ["Collections", "/admin/collections"],
  ["Upload", "/admin/upload"], ["Intake", "/admin/intake"], ["Library health", "/admin/health"], ["Quotes", "/admin/quotes"],
  ["Citekeys", "/admin/citekeys"], ["Changes", "/admin/changes"], ["Sync log", "/admin/sync"], ["About", "/admin/about"],
];

export const page = (c: AdminContext, title: string, current: string, body: string, extra: { css?: string; script?: string } = {}) =>
  frame({ site: "Papers admin", title, nav: NAV, current, who: c.who, ...extra }, body);

const ago = (iso: string | null) => {
  if (!iso) return "never";
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  return s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`;
};

const STATUS_BADGE: Record<string, string> = { indexed: "good", no_text: "warn", missing: "warn", failed: "bad" };
export const badge = (status: string | null) => `<span class="badge ${STATUS_BADGE[status ?? ""] ?? ""}">${esc(status ?? "not indexed yet")}</span>`;

const rows = (o: Record<string, number>) => Object.entries(o).map(([k, v]) => `<div><span>${esc(k)}</span><span>${num(v)}</span></div>`).join("") || '<div><span class="note">none</span></div>';

export async function adminDashboard(s: Stores, c: AdminContext, synced: string | null = null): Promise<string> {
  const st = papersStatus(s);
  const w = await intakeWorklist(s, { limit: 1 }, false);
  const errors = [st.zotero.error, st.last_index.error, st.public_catalogue.error].filter(Boolean) as string[];
  const notice = synced === "1" ? "Synced with Zotero." : synced === "mirror_failed" ? "Synced, but holdings-mcp's mirror couldn't refresh first, so changes from the last 2 minutes may be missing." : "";
  const body = `<h1>Papers</h1><p class="sub">Zotero library ${esc(st.library)}, synced ${esc(ago(st.zotero.synced_at))} (version ${num(st.zotero.version)}); indexed ${esc(ago(st.last_index.at))}.</p>
<form class="filters" method="post" action="/admin/refresh"><button>Sync with Zotero now</button>${notice ? ` <span class="note">${esc(notice)}</span>` : ""}</form>
${errors.length ? `<div class="card" style="border-color:var(--danger)"><h3>Errors</h3>${errors.map((e) => `<pre style="white-space:pre-wrap;margin:0">${esc(e)}</pre>`).join("")}</div><br>` : ""}
<div class="grid">
<div class="card"><h3>Papers</h3><div class="big">${num(st.papers.total)}</div><div class="rows">${rows({ "with a PDF": st.papers.with_pdf, "without a PDF": st.papers.without_pdf, searchable: st.papers.searchable })}</div></div>
<div class="card"><h3>By type</h3><div class="rows">${rows(st.by_type)}</div></div>
<div class="card"><h3>PDFs</h3><div class="rows">${rows(st.files)}</div></div>
<div class="card"><h3>Page labels</h3><div class="rows">${rows({ ...st.page_labels, pinned: st.pinned })}</div></div>
<div class="card"><h3><a href="/admin/intake">Intake</a></h3><div class="rows">${rows({ "free copy found": w.missing_pdf.counts.free_copy, "no free copy known": w.missing_pdf.counts.no_free_copy, "not checked": w.missing_pdf.counts.not_checked, "no DOI": w.missing_pdf.counts.no_doi, ...st.intake })}</div></div>
<div class="card"><h3>Public catalogue</h3>${c.publicLevel === "none" ? '<p class="note">Off (PAPERS_PUBLIC=none).</p>'
    : `<div class="rows">${rows({ papers: c.publicPapers ?? 0 })}</div><p class="note">Built ${esc(ago(c.publicBuiltAt ?? null))}.${c.publicUrl ? ` <a href="${esc(c.publicUrl)}">${esc(c.publicUrl)}</a>` : ""}</p>`}</div>
</div>
<h2>Problems</h2>${st.problems.length ? `<div class="scroll"><table><thead><tr><th>Paper</th><th>PDF</th><th>State</th><th>Why</th></tr></thead><tbody>${(st.problems as { paper: string; citekey: string | null; title: string; filename: string | null; status: string; error: string | null }[]).map((p) =>
    `<tr><td><a href="/admin/papers/${esc(encodeURIComponent(p.paper))}">${paperName({ key: p.paper, citekey: p.citekey, title: p.title })}</a></td><td>${esc(p.filename ?? "")}</td><td>${badge(p.status)}</td><td>${esc(p.error ?? (p.status === "no_text" ? "a scan with no text layer" : p.status === "missing" ? "not on the WebDAV server" : ""))}</td></tr>`).join("")}</tbody></table></div>` : '<p class="empty">None.</p>'}
<p class="note">Sources: Zotero through ${esc(st.zotero.source)}; files from ${esc(st.webdav)}.</p>`;
  return page(c, "Dashboard", "/admin", body);
}

interface PaperRow {
  key: string; citekey: string | null; title: string; year: number | null; venue: string | null; item_type: string; doi: string | null;
  attachment: string | null; status: string | null; error: string | null; page_count: number | null; label_source: string | null;
}

const SHOW: Record<string, [string, string]> = {
  all: ["All", "1"],
  pdf: ["With a PDF", "a.key IS NOT NULL"],
  no_pdf: ["Without a PDF", "a.key IS NULL"],
  problems: ["Problems", "f.status IN ('failed', 'no_text', 'missing')"],
  file_labels: ["Labels are file positions", "f.label_source = 'file'"],
};

/** The papers list's orders; journal sorts by journal, then year. added is Zotero's date added. */
const SORT: Record<string, [string, string]> = {
  citekey: ["Citekey", "i.citekey IS NULL, i.citekey, i.title"],
  title: ["Title", "i.title COLLATE NOCASE"],
  year: ["Newest first", "i.year IS NULL, i.year DESC, i.title COLLATE NOCASE"],
  year_asc: ["Oldest first", "i.year IS NULL, i.year, i.title COLLATE NOCASE"],
  journal: ["Journal", "i.venue IS NULL, lower(trim(i.venue)), i.year DESC, i.title COLLATE NOCASE"],
  added: ["Recently added", "json_extract(i.data, '$.dateAdded') DESC"],
};

/** A journal's name as papers-mcp groups it: case and stray spaces don't make two journals. */
export const JOURNAL = "lower(trim(i.venue))";

export function adminPapers(s: Stores, c: AdminContext, params: URLSearchParams): string {
  const show = SHOW[params.get("show") ?? ""] ? params.get("show")! : "pdf";
  const sort = SORT[params.get("sort") ?? ""] ? params.get("sort")! : "citekey";
  const group = params.get("group") === "journal" ? "journal" : "";
  const q = (params.get("q") ?? "").trim().slice(0, 200);
  const collection = (params.get("collection") ?? "").trim();
  const year = Number.parseInt(params.get("year") ?? "", 10) || null;
  const venue = (params.get("venue") ?? "").trim().slice(0, 300);
  const args: unknown[] = [];
  let where = "";
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    where += " AND (i.title LIKE ? ESCAPE '\\' OR i.creators LIKE ? ESCAPE '\\' OR i.citekey LIKE ? ESCAPE '\\' OR i.key = ? OR i.doi LIKE ? ESCAPE '\\')";
    args.push(like, like, like, q, like);
  }
  if (collection) {
    where += " AND EXISTS (SELECT 1 FROM json_each(i.data, '$.collections') WHERE value = ?)";
    args.push(collection);
  }
  if (year) {
    where += " AND i.year = ?";
    args.push(year);
  }
  if (venue) {
    where += ` AND ${JOURNAL} = lower(trim(?))`;
    args.push(venue);
  }
  const list = s.db.prepare(`SELECT i.key, i.citekey, i.title, i.year, i.venue, i.item_type, i.doi, a.key AS attachment, f.status, f.error, f.page_count, f.label_source
    FROM items i LEFT JOIN attachments a ON a.parent_key = i.key AND a.trashed = 0 AND a.content_type = 'application/pdf' AND a.link_mode IN ('imported_file', 'imported_url')
    LEFT JOIN files f ON f.attachment_key = a.key
    WHERE i.trashed = 0 AND ${SHOW[show][1]} ${where} ORDER BY ${group ? "i.venue IS NULL, lower(trim(i.venue)), " : ""}${SORT[sort][1]} LIMIT 2000`).all(...args) as PaperRow[];
  const keep = { ...(q ? { q } : {}), ...(collection ? { collection } : {}), ...(year ? { year: String(year) } : {}), ...(venue ? { venue } : {}),
    ...(sort !== "citekey" ? { sort } : {}), ...(group ? { group } : {}) };
  const tabs = Object.entries(SHOW).map(([k, [label]]) => {
    const p = new URLSearchParams({ show: k, ...keep });
    return k === show ? `<strong>${label}</strong>` : `<a href="/admin/papers?${esc(p.toString())}">${label}</a>`;
  }).join(" · ");
  const option = (value: string, label: string, selected: boolean) => `<option value="${esc(value)}"${selected ? " selected" : ""}>${esc(label)}</option>`;
  const collections = collectionChoices(s);
  const years = s.db.prepare("SELECT DISTINCT year FROM items WHERE trashed = 0 AND year IS NOT NULL ORDER BY year DESC").pluck().all() as number[];
  // One entry per journal, under its most used spelling.
  const venues = s.db.prepare(`SELECT (SELECT v.venue FROM items v WHERE v.trashed = 0 AND lower(trim(v.venue)) = lower(trim(i.venue)) GROUP BY v.venue ORDER BY COUNT(*) DESC, v.venue = trim(v.venue) DESC, v.venue LIMIT 1) AS venue,
    COUNT(*) AS n FROM items i WHERE i.trashed = 0 AND i.venue IS NOT NULL AND trim(i.venue) != '' GROUP BY ${JOURNAL} ORDER BY ${JOURNAL}`).all() as { venue: string; n: number }[];
  // A group's heading is its journal's name as the filter and the Journals tab give it, whatever the rows' order.
  const names = new Map(venues.map((v) => [v.venue.trim().toLowerCase(), v.venue.trim()]));
  const filters = `<form class="filters" method="get"><input type="hidden" name="show" value="${esc(show)}">
<input type="search" name="q" value="${esc(q)}" placeholder="Title, author, citekey, key, or DOI" aria-label="Search">
${collections.length ? `<select name="collection" aria-label="Collection">${option("", "Any collection", !collection)}${collections.map((k) => option(k.key, `${k.path} (${num(k.papers)})`, k.key === collection)).join("")}</select>` : ""}
<select name="year" aria-label="Year">${option("", "Any year", !year)}${years.map((y) => option(String(y), String(y), y === year)).join("")}</select>
<select name="venue" aria-label="Journal">${option("", "Any journal", !venue)}${venues.map((v) => option(v.venue, `${v.venue} (${num(v.n)})`, v.venue.trim().toLowerCase() === venue.toLowerCase())).join("")}</select>
<select name="sort" aria-label="Sort">${Object.entries(SORT).map(([k, [label]]) => option(k, label, k === sort)).join("")}</select>
<label class="note"><input type="checkbox" name="group" value="journal"${group ? " checked" : ""}> Group by journal</label>
<button>Show</button>${Object.keys(keep).length ? ` <a href="/admin/papers?show=${esc(show)}">Clear</a>` : ""}</form>`;
  const body = `<h1>Papers</h1><p class="sub">${num(list.length)} shown. ${tabs}</p>
${filters}
${!list.length ? '<p class="empty">No papers.</p>' : group ? byJournal(list, names).map(([name, rows]) => `<h2>${name ? `<a href="/admin/papers?${esc(new URLSearchParams({ show, venue: name }).toString())}">${esc(name)}</a>` : "No journal"} <span class="count">${num(rows.length)}</span></h2>${paperTable(rows)}`).join("") : paperTable(list)}`;
  return page(c, "Papers", "/admin/papers", body);
}

/** Rows grouped by journal, in the order given, each under its journal's name (names: by lowercased, trimmed name). */
function byJournal<T extends { venue: string | null }>(rows: T[], names: Map<string, string>): [string, T[]][] {
  const groups = new Map<string, [string, T[]]>();
  for (const r of rows) {
    const k = (r.venue ?? "").trim().toLowerCase();
    const g = groups.get(k) ?? groups.set(k, [names.get(k) ?? (r.venue ?? "").trim(), []]).get(k)!;
    g[1].push(r);
  }
  return [...groups.values()];
}

function paperTable(list: PaperRow[]): string {
  const paperLink = (r: PaperRow) => `/admin/papers/${encodeURIComponent(r.key)}`;
  return `<div class="scroll"><table><thead><tr><th>Citekey</th><th>Year</th><th>Title</th><th>Journal</th><th>PDF</th><th class="num">Pages</th><th>Labels</th><th></th></tr></thead><tbody>${list.map((r) =>
    `<tr><td><a href="${esc(paperLink(r))}">${paperName(r)}</a></td><td>${esc(r.year)}</td><td>${esc(r.title)}${r.doi ? ` <a class="note" href="https://doi.org/${esc(r.doi.replace(/^https?:\/\/(dx\.)?doi\.org\//i, ""))}">DOI</a>` : ""}</td><td>${esc(r.venue ?? "")}</td>
<td>${r.attachment ? `${badge(r.status)}${r.error ? `<div class="note">${esc(r.error)}</div>` : ""}` : '<span class="note">none</span>'}</td><td class="num">${r.page_count ?? ""}</td><td>${esc(r.label_source ?? "")}</td>
<td>${r.attachment && r.status === "indexed" ? `<a href="/admin/papers/${esc(encodeURIComponent(r.attachment))}/read">Read</a>` : ""}</td></tr>`).join("")}</tbody></table></div>`;
}

export async function adminIntake(s: Stores, c: AdminContext, done: { uploads?: string | null; calibre?: string | null } = {}): Promise<string> {
  return page(c, "Intake", "/admin/intake", await intakePage(s, done), { css: INTAKE_CSS, script: INTAKE_SCRIPT });
}

/** /admin/upload: the upload box and the upload-paper folder's files, filed from here (src/web/intakeForms.ts). */
export function adminUpload(s: Stores, c: AdminContext, done: { uploads?: string | null } = {}): string {
  return page(c, "Upload", "/admin/upload", `<h1>Upload</h1>
<p class="sub">PDFs of papers: drop them here, or put them in the upload-paper folder on the NAS. Each is read for its DOI or arXiv id, looked up, and filed into Zotero when you say.</p>
${uploadSection(s, done.uploads ?? null)}`, { css: INTAKE_CSS, script: INTAKE_SCRIPT });
}
