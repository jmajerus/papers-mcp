import { calibreWorklist, fileCalibrePapers } from "../calibre.js";
import type { Stores } from "../papers.js";
import { fileUploads, scanUploads, uploadIdent, uploadWorklist } from "../uploads.js";
import { type Sent, markSent, sendPrepared } from "../zoteroMcp.js";
import { esc, num, paperName, scriptHash } from "./layout.js";

/**
 * The intake page's two folders of PDFs, upload-paper and the Calibre migration, as forms: tick files, then
 * "Look up" (papers-mcp finds the record and shows what filing would do), "File in Zotero" (papers-mcp makes the
 * prepared zotero-mcp calls: pressing it is the owner's approval), or skip / return as books. Picking one of a
 * file's candidates, or typing a DOI, ticks it too, and files it as that record.
 *
 *   POST /admin/intake/uploads   do = scan | lookup | file | skip; file = sha256 (repeated); doi:<sha256> = a DOI
 *   POST /admin/intake/calibre   do = lookup | file | return; record = Calibre UUID (repeated); doi:<uuid> = a DOI
 */

type Candidate = { doi: string | null; title: string; year: string | number | null; authors?: string[]; venue?: string | null };
type Filing = { record_title: string | null; doi: string | null; paper: string | null; does: string; next?: string | null; error?: string; citekey?: string };

const ago = (iso: string | null) => {
  if (!iso) return "never";
  const sec = Math.round((Date.now() - Date.parse(iso)) / 1000);
  return sec < 90 ? `${sec} s ago` : sec < 5400 ? `${Math.round(sec / 60)} min ago` : sec < 129600 ? `${Math.round(sec / 3600)} h ago` : `${Math.round(sec / 86400)} days ago`;
};
const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const doiLink = (doi: string | null) => (doi ? `<a href="https://doi.org/${esc(doi)}"><code>${esc(doi)}</code></a>` : "");

/** A file's candidates as choices: picking one files it as that record. */
function choices(name: string, list: Candidate[]): string {
  return `<div class="choices">${list.filter((c) => c.doi).map((c) => `<label><input type="radio" name="${esc(name)}" value="${esc(c.doi)}"> ${esc(c.title)}<span class="note"> ${esc([c.authors?.join("; "), c.year, c.venue].filter(Boolean).join(" · "))}</span> ${doiLink(c.doi)}</label>`).join("")}
<label class="note">Another DOI: <input type="text" name="${esc(name)}:other" size="28" placeholder="10.…" aria-label="Another DOI"></label></div>`;
}

function filingCell(f: Filing): string {
  if (f.does === "sending") return "Being filed now, by another press.";
  if (f.does === "stalled") {
    return `<span class="bad-text">Cut off mid-send${f.error ? `: ${esc(f.error)}` : ""}.</span> Zotero may have its last call already.
<div class="note">Check Zotero${f.paper ? ` (item <code>${esc(f.paper)}</code>)` : ` (Papers MCP/Staging, by its title${f.doi ? ` or DOI ${doiLink(f.doi)}` : ""})`}${f.next ? `: if it has what <code>${esc(f.next)}</code> does, Mark as sent; if not, Retry` : ": then Retry, or Mark as sent"}.</div>`;
  }
  if (f.does === "sent") return `Sent to Zotero${f.paper ? ` as <code>${esc(f.paper)}</code>` : ""}. It shows as filed once the sync indexes its PDF.`;
  const what = f.does === "add" ? `Adds <strong>${esc(f.record_title)}</strong> ${doiLink(f.doi)} to Zotero with this PDF`
    : `Attaches this PDF to <code>${esc(f.paper)}</code> <strong>${esc(f.record_title)}</strong> ${doiLink(f.doi)}`;
  const key = f.citekey ? `<div class="note">${f.does === "add" ? "Its citekey will be" : "Sets its citekey to"} <code>${esc(f.citekey)}</code>${f.does === "add" ? " (an item already in Zotero keeps its own)" : ""}.</div>` : "";
  return `${what}${key}${f.error ? `<div class="bad-text">Last try stopped: ${esc(f.error)}</div>` : ""}`;
}

const groupTable = (group: string, label: string, rows: string[], head: string[], open = true) => rows.length
  ? `<details class="group"${open ? " open" : ""}><summary><strong>${esc(label)}</strong> <span class="count">${num(rows.length)}</span></summary>
<table><thead><tr><th><input type="checkbox" data-all="${esc(group)}" aria-label="Select all: ${esc(label)}"></th>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></details>`
  : "";

const tick = (group: string, name: string, value: string) => `<td><input type="checkbox" name="${esc(name)}" value="${esc(value)}" data-group="${esc(group)}" aria-label="Select"></td>`;

function notice(text: string | null): string {
  return text ? `<p class="notice">${esc(text)}</p>` : "";
}

function filingOff(s: Stores): string {
  return s.config.zoteroMcpUrl ? "" : '<p class="note">Filing from this page is off (PAPERS_ZOTERO_MCP_URL): "File in Zotero" only prepares the calls, for an agent to make.</p>';
}

export function uploadSection(s: Stores, done: string | null = null): string {
  const w = uploadWorklist(s, { limit: 5000 });
  const head = `<h2 id="uploads">From upload-paper ${w.total ? `<span class="count">${num(w.total)}</span>` : ""}</h2>
<p class="sub">Folder <code>${esc(w.folder)}</code>, scanned ${esc(ago(w.scanned_at))}. Files are only ever added here: clearing a filed PDF from the folder is yours.</p>${notice(done)}
<form method="post" action="/admin/intake/uploads" class="filters"><button name="do" value="scan">Scan folder now</button></form>
${s.config.uploadDir ? `<div class="dropzone" id="dropzone"><label>Upload PDFs into the folder: <input type="file" id="upload-pdf" accept="application/pdf,.pdf" multiple></label>
<button type="button" id="upload-go">Upload</button> <span class="note" id="upload-status">or drop PDFs here.</span></div>` : ""}`;
  // Unreadable folder: the rows are from the last scan and can't be served, so none is offered for filing.
  if (!w.total || w.error) {
    return `<section>${head}<p class="empty">${w.error ? `Not scanned: ${esc(w.error)}` : s.config.uploadDir ? "No PDFs in the folder." : "The folder is off (PAPERS_UPLOAD_DIR)."}</p></section>`;
  }
  const file = (f: (typeof w.files)[number]) => `${esc(f.path)}<div class="note">${f.pages ? `${num(f.pages)} pp. · ` : ""}${mb(f.size)}${f.identifier ? ` · <code>${esc(f.identifier)}</code>` : ""}</div>`;
  const row = (group: string, f: (typeof w.files)[number], cell: string, selectable = true) =>
    `<tr>${selectable ? tick(group, "file", f.sha256) : "<td></td>"}<td>${file(f)}</td><td>${cell}</td></tr>`;
  const by = (state: string) => w.files.filter((f) => f.state === state);
  const zotero = (f: (typeof w.files)[number]) => ("paper" in f && f.paper ? `${paperName({ key: f.paper, citekey: f.citekey, title: f.zotero_title })}${f.citekey ? ` ${esc(f.zotero_title ?? "")}` : ""}` : "");
  const groups = [
    groupTable("u-ready", "Ready to file", by("prepared").map((f) => row("u-ready", f, filingCell(f.filing as Filing))), ["File", "Filing"]),
    groupTable("u-confirm", "Waiting on you: pick the record", by("confirm").map((f) => row("u-confirm", f, choices(`doi:${f.sha256}`, ("candidates" in f ? f.candidates ?? [] : []) as Candidate[]))), ["File", "Candidates"]),
    groupTable("u-new", "Not looked up yet", [...by("attach"), ...by("add"), ...by("match")].map((f) => row("u-new", f,
      f.state === "attach" ? `Its identifier names ${zotero(f)}, which has no PDF; the lookup checks the title before attaching.`
        : f.state === "add" ? "Has an identifier: the lookup finds its record and checks the title against the first page."
          : "No DOI or arXiv id on its first pages: the lookup searches by its file name and first lines.")), ["File", ""]),
    groupTable("u-stalled", "Cut off mid-send: check Zotero", by("stalled").map((f) => row("u-stalled", f, filingCell(f.filing as Filing))), ["File", ""]),
    groupTable("u-sending", "Being filed now", by("sending").map((f) => row("u-sending", f, filingCell(f.filing as Filing), false)), ["File", ""]),
    groupTable("u-sent", "Sent to Zotero", by("sent").map((f) => row("u-sent", f, filingCell(f.filing as Filing), false)), ["File", ""]),
    groupTable("u-unreadable", "Unreadable", by("unreadable").map((f) => row("u-unreadable", f, `<span class="bad-text">${esc(f.error ?? "")}</span>`)), ["File", "Why"]),
    groupTable("u-in", "Already in Zotero with a PDF", by("in_zotero").map((f) => row("u-in", f, zotero(f))), ["File", "Zotero"], false),
    groupTable("u-filed", "Filed: clear these from the folder", by("filed").map((f) => row("u-filed", f, zotero(f), false)), ["File", "Zotero"], false),
    groupTable("u-skipped", "Skipped", by("skipped").map((f) => row("u-skipped", f, "")), ["File", ""], false),
  ].join("");
  return `<section>${head}${filingOff(s)}
<form method="post" action="/admin/intake/uploads">
<div class="filters toolbar"><button name="do" value="lookup">Look up selected</button><button name="do" value="file" class="primary">File selected in Zotero</button><button name="do" value="skip">Skip selected</button>${by("stalled").length ? '<button name="do" value="retry">Retry cut-off</button><button name="do" value="marksent">Mark cut-off as sent</button>' : ""}
<span class="note">Look up shows what filing would do. File in Zotero makes the calls through zotero-mcp; a file not looked up yet is only looked up.</span></div>
${groups}</form></section>`;
}

/** The intake page's line about the upload-paper folder: its counts, with a link to the Upload tab that files them. */
export function uploadSummary(s: Stores): string {
  const w = uploadWorklist(s, { limit: 1 });
  const waiting = (w.counts.confirm ?? 0) + (w.counts.prepared ?? 0) + (w.counts.stalled ?? 0) + (w.counts.add ?? 0) + (w.counts.attach ?? 0) + (w.counts.match ?? 0);
  return `<section><h2 id="uploads">From upload-paper <span class="count">${num(w.total)}</span></h2>
<p>${w.error ? `Not scanned: ${esc(w.error)}. ` : ""}${waiting ? `${num(waiting)} waiting to be looked up or filed` : "Nothing waiting"}${w.counts.filed ? `; ${num(w.counts.filed)} filed, to clear from the folder` : ""}. <a href="/admin/upload">Upload and file them</a>.</p></section>`;
}

export function calibreSection(s: Stores, done: string | null = null): string {
  const w = calibreWorklist(s, { limit: 5000 });
  const head = `<h2 id="calibre">From Calibre ${w.total ? `<span class="count">${num(w.total)}</span>` : ""}</h2>
<p class="sub">Records corpus-mcp says look like papers, copied ${esc(ago(w.synced_at))}${w.returned ? `; ${num(w.returned)} returned as books` : ""}. A filed record's Calibre copy is retired by corpus-mcp.</p>${notice(done)}`;
  if (!w.total) return `<section>${head}<p class="empty">${w.error ? `Not copied: ${esc(w.error)}` : "corpus-mcp lists no Calibre records that look like papers yet."}</p></section>`;
  type R = (typeof w.records)[number];
  const rec = (r: R) => `${esc(r.title)} <code class="note">${esc(r.book_id)}</code><div class="note">${esc([r.authors.join("; "), r.year, r.pages ? `${r.pages} pp.` : null].filter(Boolean).join(" · "))}${r.identifier ? ` · <code>${esc(r.identifier)}</code>` : ""}${r.signals.length ? ` · ${esc(r.signals.join(", "))}` : ""}</div>`;
  const row = (group: string, r: R, cell: string, selectable = true) =>
    `<tr>${selectable ? tick(group, "record", r.calibre_uuid) : "<td></td>"}<td>${rec(r)}</td><td>${cell}</td></tr>`;
  const by = (state: string) => w.records.filter((r) => r.state === state);
  const zotero = (r: R) => ("paper" in r && r.paper ? paperName({ key: r.paper, citekey: r.citekey, title: "zotero_title" in r ? (r.zotero_title as string | null) : null }) : "");
  const groups = [
    groupTable("c-ready", "Ready to file", by("prepared").map((r) => row("c-ready", r, filingCell(r.filing as Filing))), ["Record", "Filing"]),
    groupTable("c-confirm", "Waiting on you: pick the record, or return it as a book", by("confirm").map((r) => row("c-confirm", r, choices(`doi:${r.calibre_uuid}`, ("candidates" in r ? r.candidates ?? [] : []) as Candidate[]))), ["Record", "Candidates"]),
    groupTable("c-new", "Not looked up yet", [...by("attach"), ...by("add"), ...by("match")].map((r) => row("c-new", r,
      r.state === "attach" ? `Matches ${zotero(r)}, which has no PDF.` : r.state === "add" ? "Has an identifier." : "No identifier: the lookup searches by its title.")), ["Record", ""]),
    groupTable("c-stalled", "Cut off mid-send: check Zotero", by("stalled").map((r) => row("c-stalled", r, filingCell(r.filing as Filing))), ["Record", ""]),
    groupTable("c-sending", "Being filed now", by("sending").map((r) => row("c-sending", r, filingCell(r.filing as Filing), false)), ["Record", ""]),
    groupTable("c-sent", "Sent to Zotero", by("sent").map((r) => row("c-sent", r, filingCell(r.filing as Filing), false)), ["Record", ""]),
    groupTable("c-book", "In Zotero, not as a paper", by("in_zotero_not_paper").map((r) => row("c-book", r, "corpus-mcp matches it to a Zotero item papers-mcp doesn't index: likely a book.")), ["Record", ""]),
    groupTable("c-filed", "Filed", by("filed").map((r) => row("c-filed", r, zotero(r), false)), ["Record", "Zotero"], false),
  ].join("");
  return `<section>${head}${filingOff(s)}
<form method="post" action="/admin/intake/calibre">
<div class="filters toolbar"><button name="do" value="lookup">Look up selected</button><button name="do" value="file" class="primary">File selected in Zotero</button><button name="do" value="return">Return selected as books</button>${by("stalled").length ? '<button name="do" value="retry">Retry cut-off</button><button name="do" value="marksent">Mark cut-off as sent</button>' : ""}
<span class="note">Returned records stay in Calibre as books.</span></div>
${groups}</form></section>`;
}

export const INTAKE_CSS = `
.toolbar { position: sticky; top: 0; background: var(--bg, var(--surface)); padding: 8px 0; z-index: 1; }
button.primary { background: var(--accent); color: var(--accent-text); border-color: transparent; }
details.group { margin: 10px 0 18px; }
details.group summary { cursor: pointer; padding: 4px 0; }
.choices label { display: block; padding: 2px 0; }
.notice { background: var(--ok-bg); border-radius: 6px; padding: 8px 12px; }
.bad-text { color: var(--danger); }
.sub code { font-size: 0.85rem; }
.dropzone { border: 2px dashed var(--border); border-radius: 8px; padding: 12px 14px; margin: 8px 0 14px; }
.dropzone.over { border-color: var(--accent); background: var(--chip); }`;

/** "Select all" for each group's header checkbox, and a pick among candidates ticks the row. */
export const INTAKE_SCRIPT = `document.addEventListener("change",function(e){var t=e.target;if(!(t instanceof HTMLInputElement))return;
if(t.dataset.all){document.querySelectorAll('input[data-group="'+t.dataset.all+'"]').forEach(function(b){b.checked=t.checked});return;}
if((t.type==="radio"||t.type==="text")&&t.name.indexOf("doi:")===0){var r=t.closest("tr");var b=r&&r.querySelector("input[data-group]");if(b)b.checked=true;}});
(function(){var z=document.getElementById("dropzone");if(!z)return;var input=document.getElementById("upload-pdf"),go=document.getElementById("upload-go"),status=document.getElementById("upload-status");
function send(files){files=Array.prototype.slice.call(files||[]);if(!files.length){status.textContent="Choose or drop PDFs first.";return;}go.disabled=true;var token=null,i=0;
function next(){if(i>=files.length){location.href="/admin/upload?done="+encodeURIComponent(token||"");return;}var f=files[i++];
status.textContent="Uploading "+f.name+" ("+i+" of "+files.length+")…";
fetch("/admin/intake/uploads/file?name="+encodeURIComponent(f.name)+(token?"&then="+encodeURIComponent(token):""),{method:"POST",headers:{"content-type":"application/pdf"},body:f})
.then(function(r){return r.json();}).then(function(j){token=j.token||token;next();}).catch(function(e){status.textContent="Stopped at "+f.name+": "+e.message;go.disabled=false;});}
next();}
go.addEventListener("click",function(){send(input.files);});
z.addEventListener("dragover",function(e){e.preventDefault();z.classList.add("over");});
z.addEventListener("dragleave",function(){z.classList.remove("over");});
z.addEventListener("drop",function(e){e.preventDefault();z.classList.remove("over");send(e.dataTransfer.files);});})();`;
export const INTAKE_CSP_SCRIPT = scriptHash(INTAKE_SCRIPT);

/** What the person picked for one row: a typed DOI wins over a picked candidate. */
function pickedDoi(form: URLSearchParams, key: string): string | null {
  return form.get(`doi:${key}:other`)?.trim() || form.get(`doi:${key}`)?.trim() || null;
}

/** The ticked rows, and those with a picked or typed DOI, which count as ticked. */
function selected(form: URLSearchParams, name: string): string[] {
  const keys = new Set(form.getAll(name).map((v) => v.trim()).filter(Boolean));
  for (const [k, v] of form) {
    const m = k.match(/^doi:([^:]+)(?::other)?$/);
    if (m && v.trim()) keys.add(m[1]);
  }
  return [...keys];
}

const plural = (n: number, one: string, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;

function sentSummary(sent: Sent[]): string[] {
  const ok = sent.filter((x) => x.ok).length;
  const failed = sent.filter((x) => !x.ok);
  return [
    ...(ok ? [`Sent ${plural(ok, "filing")} to Zotero; they show as filed once the sync that's starting now indexes them.`] : []),
    ...(failed.length ? [`${plural(failed.length, "filing")} stopped: ${failed.map((f) => f.error).join("; ")}`] : []),
  ];
}

function counted(actions: string[], labels: Record<string, string>): string {
  const counts: Record<string, number> = {};
  for (const a of actions) counts[a] = (counts[a] ?? 0) + 1;
  return Object.entries(counts).map(([a, n]) => `${num(n)} ${labels[a] ?? a}`).join(", ");
}

const LOOKED: Record<string, string> = {
  add: "ready to add", attach: "ready to attach", prepared: "already ready", confirm: "waiting on you", filed: "already filed",
  in_zotero: "already in Zotero with a PDF", sending: "being filed now", stalled: "cut off mid-send (check Zotero)", sent: "sent already", error: "not looked up (lookup failed)", unreadable: "unreadable", book: "typed as books", in_zotero_not_paper: "in Zotero, not as a paper",
};

export interface IntakeAction { message: string; sync: boolean }

/** Retry or Mark as sent, for filings cut off mid-send, once a person has checked Zotero. Other rows are left. */
async function stalled(s: Stores, action: "retry" | "marksent", idents: string[], by?: string): Promise<IntakeAction> {
  if (action === "marksent") {
    const n = markSent(s, idents, by);
    return { message: n ? `Marked ${plural(n, "filing")} as sent; the sync that's starting now shows them filed once it indexes their PDFs.` : "Nothing selected was cut off mid-send.", sync: n > 0 };
  }
  const sent = await sendPrepared(s, idents, by, { retry: true });
  return { message: sentSummary(sent).join(" ") || "Nothing selected was cut off mid-send.", sync: sent.some((x) => x.ok) };
}

/** POST /admin/intake/uploads. */
export async function uploadAction(s: Stores, form: URLSearchParams, by?: string): Promise<IntakeAction> {
  const action = form.get("do");
  if (action === "scan") {
    const r = await scanUploads(s);
    return { message: r.error ? `Not scanned: ${r.error}` : `Scanned: ${plural(r.scanned, "new or changed file")}.`, sync: false };
  }
  const picked = selected(form, "file");
  if (!picked.length) return { message: "Nothing selected.", sync: false };
  if (action === "skip") {
    const out = await fileUploads(s, { files: picked, skip: true }, by);
    const kept = out.files.filter((f) => f.action !== "skipped").length;
    return { message: `Skipped ${plural(picked.length - kept, "file")}.${kept ? ` ${plural(kept, "file")} not skipped: filing under way or done.` : ""}`, sync: false };
  }
  if (action === "retry" || action === "marksent") return stalled(s, action, picked.map(uploadIdent), by);
  if (action !== "lookup" && action !== "file") return { message: "Unknown action.", sync: false };
  // A picked record is the person's choice, so it's prepared and, with File, sent in the same press. Any other
  // file not prepared yet is only looked up, to be checked before it's filed.
  const withDoi = picked.filter((k) => pickedDoi(form, k));
  const rest = picked.filter((k) => !pickedDoi(form, k));
  const actions: string[] = [];
  const ready: string[] = [];
  for (const k of withDoi) {
    const out = await fileUploads(s, { files: [k], doi: pickedDoi(form, k)! }, by);
    for (const f of out.files) { actions.push(String(f.action)); if (f.action === "add" || f.action === "attach" || f.action === "prepared") ready.push(String(f.sha256)); }
  }
  let looked = 0;
  if (rest.length) {
    const out = await fileUploads(s, { files: rest }, by);
    for (const f of out.files) {
      actions.push(String(f.action));
      if (f.action === "prepared") ready.push(String(f.sha256));
      if (f.action === "add" || f.action === "attach") looked++;
    }
  }
  const lines = [`Looked up: ${counted(actions, LOOKED)}.`];
  if (action === "file") {
    const sent = await sendPrepared(s, ready.map(uploadIdent), by);
    lines.push(...sentSummary(sent));
    if (looked > 0) lines.push(`${plural(looked, "file")} looked up just now: check what filing does, then press File again.`);
    return { message: lines.join(" "), sync: sent.some((x) => x.ok) };
  }
  return { message: lines.join(" "), sync: false };
}

/** POST /admin/intake/calibre. */
export async function calibreAction(s: Stores, form: URLSearchParams, by?: string): Promise<IntakeAction> {
  const action = form.get("do");
  const picked = selected(form, "record");
  if (!picked.length) return { message: "Nothing selected.", sync: false };
  if (action === "return") {
    const out = await fileCalibrePapers(s, { calibre: picked, return_as_book: true }, by);
    const kept = out.records.filter((r) => r.action !== "returned").length;
    return { message: `Returned ${plural(picked.length - kept, "record")} to corpus-mcp as books.${kept ? ` ${plural(kept, "record")} not returned: filing under way or done.` : ""}`, sync: false };
  }
  if (action === "retry" || action === "marksent") return stalled(s, action, picked.map((u) => `calibre:${u}`), by);
  if (action !== "lookup" && action !== "file") return { message: "Unknown action.", sync: false };
  const withDoi = picked.filter((k) => pickedDoi(form, k));
  const rest = picked.filter((k) => !pickedDoi(form, k));
  const actions: string[] = [];
  const ready: string[] = [];
  for (const k of withDoi) {
    const out = await fileCalibrePapers(s, { calibre: [k], doi: pickedDoi(form, k)! }, by);
    for (const r of out.records) { actions.push(String(r.action)); if (r.action === "add" || r.action === "attach" || r.action === "prepared") ready.push(String(r.calibre_uuid)); }
  }
  let looked = 0;
  if (rest.length) {
    const out = await fileCalibrePapers(s, { calibre: rest }, by);
    for (const r of out.records) {
      actions.push(String(r.action));
      if (r.action === "prepared") ready.push(String(r.calibre_uuid));
      if (r.action === "add" || r.action === "attach") looked++;
    }
  }
  const lines = [`Looked up: ${counted(actions, LOOKED)}.`];
  if (action === "file") {
    const sent = await sendPrepared(s, ready.map((u) => `calibre:${u}`), by);
    lines.push(...sentSummary(sent));
    if (looked > 0) lines.push(`${plural(looked, "record")} looked up just now: check what filing does, then press File again.`);
    return { message: lines.join(" "), sync: sent.some((x) => x.ok) };
  }
  return { message: lines.join(" "), sync: false };
}
