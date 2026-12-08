import type { Stores } from "../papers.js";
import { type AdminContext, page } from "./admin.js";
import { esc, num, paperName } from "./layout.js";
import { FOLD_CSS } from "./library.js";

/**
 * The admin's history pages, read-only:
 *
 *   /admin/changes   what changed, newest first: papers added or edited in Zotero, PDFs indexed, intake decisions
 *                    and filings, and quotes anchored or moved; by kind and by day
 *   /admin/sync      each refresh: what started it, how long it took, what it did, and its errors (refresh_runs)
 */

interface Change { at: string; kind: string; what: string; detail: string }

const KINDS: Record<string, string> = {
  added: "Added in Zotero", edited: "Edited in Zotero", indexed: "PDF indexed", intake: "Intake", quote: "Quote",
};

const paperLink = (p: { key: string; citekey?: string | null; title?: string | null }) => `<a href="/admin/papers/${esc(encodeURIComponent(p.key))}">${paperName(p)}</a>`;
const option = (value: string, label: string, selected: boolean) => `<option value="${esc(value)}"${selected ? " selected" : ""}>${esc(label)}</option>`;

function changes(s: Stores, since: string): Change[] {
  const out: Change[] = [];
  const items = s.db.prepare(`SELECT key, citekey, title, json_extract(data, '$.dateAdded') AS added, json_extract(data, '$.dateModified') AS modified
    FROM items WHERE trashed = 0 AND (json_extract(data, '$.dateAdded') >= ? OR json_extract(data, '$.dateModified') >= ?)`).all(since, since) as
    { key: string; citekey: string | null; title: string; added: string | null; modified: string | null }[];
  for (const i of items) {
    if (i.added && i.added >= since) out.push({ at: i.added, kind: "added", what: paperLink(i), detail: esc(i.title) });
    // An edit is a modification some time after the item was added.
    if (i.modified && i.modified >= since && (!i.added || Date.parse(i.modified) - Date.parse(i.added) > 60_000)) {
      out.push({ at: i.modified, kind: "edited", what: paperLink(i), detail: esc(i.title) });
    }
  }
  const files = s.db.prepare(`SELECT f.indexed_at, f.page_count, f.label_source, i.key, i.citekey, i.title FROM files f JOIN attachments a ON a.key = f.attachment_key
    JOIN items i ON i.key = a.parent_key WHERE f.indexed_at >= ?`).all(since) as { indexed_at: string; page_count: number | null; label_source: string | null; key: string; citekey: string | null; title: string }[];
  for (const f of files) out.push({ at: f.indexed_at, kind: "indexed", what: paperLink(f), detail: `${esc(f.title)} <span class="note">${f.page_count ? `${num(f.page_count)} pp.` : ""}${f.label_source ? ` · labels: ${esc(f.label_source)}` : ""}</span>` });
  const intake = s.data.prepare("SELECT ident, input, status, title, item_key, updated_by, updated_at FROM intake WHERE updated_at >= ?").all(since) as
    { ident: string; input: string; status: string; title: string | null; item_key: string | null; updated_by: string | null; updated_at: string }[];
  // Anchors and intake rows are in the data store; their papers' names are in the index.
  const itemQ = s.db.prepare("SELECT key, citekey, title FROM items WHERE key = ?");
  const named = (key: string) => (itemQ.get(key) as { key: string; citekey: string | null; title: string } | undefined) ?? { key, citekey: null, title: null };
  for (const r of intake) {
    const route = r.ident.startsWith("upload:") ? "upload-paper" : r.ident.startsWith("calibre:") ? `Calibre ${r.input}` : r.input;
    out.push({ at: r.updated_at, kind: "intake", what: `<span class="chip">${esc(r.status)}</span>`, detail: `${esc(r.title ?? route)} <span class="note">${esc(route)}${r.item_key ? ` · ${paperLink(named(r.item_key))}` : ""}${r.updated_by ? ` · by ${esc(r.updated_by)}` : ""}</span>` });
  }
  const quotes = s.data.prepare(`SELECT c.at, c.kind, c.quote_id, a.item_key, a.page_label, a.text FROM anchor_changes c LEFT JOIN anchors a ON a.quote_id = c.quote_id WHERE c.at >= ?`).all(since) as
    { at: string; kind: string; quote_id: number; item_key: string | null; page_label: string | null; text: string | null }[];
  for (const q of quotes) {
    out.push({ at: q.at, kind: "quote", what: `<a href="/admin/quotes/${q.quote_id}">#${q.quote_id}</a> <span class="chip">${esc(q.kind)}</span>`,
      detail: `${q.text ? `“${esc(q.text.slice(0, 140))}${q.text.length > 140 ? "…" : ""}”` : ""} <span class="note">${q.item_key ? paperLink(named(q.item_key)) : ""}${q.page_label ? ` p. ${esc(q.page_label)}` : ""}</span>` });
  }
  return out.sort((a, b) => b.at.localeCompare(a.at));
}

export function adminChanges(s: Stores, c: AdminContext, params: URLSearchParams): string {
  const days = [7, 30, 90, 365].includes(Number(params.get("days"))) ? Number(params.get("days")) : 30;
  const kind = KINDS[params.get("kind") ?? ""] ? params.get("kind")! : "";
  const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const all = changes(s, since);
  const list = kind ? all.filter((x) => x.kind === kind) : all;
  const counts: Record<string, number> = {};
  for (const x of all) counts[x.kind] = (counts[x.kind] ?? 0) + 1;
  // Changes per day, as a row of bars.
  const perDay = new Map<string, number>();
  for (const x of list) perDay.set(x.at.slice(0, 10), (perDay.get(x.at.slice(0, 10)) ?? 0) + 1);
  const dayKeys = [...Array(days).keys()].map((n) => new Date(Date.now() - (days - 1 - n) * 86_400_000).toISOString().slice(0, 10));
  const most = Math.max(1, ...perDay.values());
  const bars = `<div class="bars" role="img" aria-label="Changes per day">${dayKeys.map((d) => `<span title="${d}: ${perDay.get(d) ?? 0}" style="height:${Math.round(((perDay.get(d) ?? 0) / most) * 100)}%"></span>`).join("")}</div>`;
  const shown = list.slice(0, 1000);
  const body = `<h1>Changes</h1><p class="sub">${num(list.length)} in the last ${days} days${list.length > shown.length ? `, the newest ${num(shown.length)} shown` : ""}. ${Object.entries(KINDS).map(([k, label]) => `${esc(label)}: ${num(counts[k] ?? 0)}`).join(" · ")}</p>
<form class="filters" method="get"><select name="kind" aria-label="Kind">${option("", "Every kind", !kind)}${Object.entries(KINDS).map(([k, label]) => option(k, label, k === kind)).join("")}</select>
<select name="days" aria-label="Days">${[7, 30, 90, 365].map((d) => option(String(d), `Last ${d} days`, d === days)).join("")}</select><button>Show</button></form>
${bars}
${shown.length ? `<div class="scroll"><table><thead><tr><th>When</th><th>Kind</th><th>What</th><th></th></tr></thead><tbody>${shown.map((x) =>
    `<tr><td class="note" style="white-space:nowrap">${esc(x.at.slice(0, 16).replace("T", " "))}</td><td>${esc(KINDS[x.kind])}</td><td>${x.what}</td><td>${x.detail}</td></tr>`).join("")}</tbody></table></div>`
    : '<p class="empty">Nothing changed.</p>'}`;
  return page(c, "Changes", "/admin/changes", body, { css: BARS_CSS });
}

const BARS_CSS = `
.bars { display: flex; align-items: flex-end; gap: 2px; height: 60px; margin: 6px 0 16px; padding: 4px; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; }
.bars span { flex: 1; background: var(--accent); min-height: 1px; border-radius: 2px 2px 0 0; }`;

interface Run { id: number; trigger: string; started_at: string; finished_at: string; ms: number; fetched: number | null; removed: number | null; indexed: number | null; failed: number | null; error: string | null; log: string }

const TRIGGERS: Record<string, string> = { timer: "Every few minutes", button: "Sync button", filing: "After filing", api: "LAN API", mcp: "refresh tool", cli: "Command line" };

export function adminSyncLog(s: Stores, c: AdminContext, params: URLSearchParams): string {
  const errors = params.get("errors") === "1";
  // A run with errors: a stage's error, or PDFs that failed to index. The filter and the 24-hour count agree.
  const FAILED = "(error IS NOT NULL OR failed > 0)";
  const runs = s.db.prepare(`SELECT * FROM refresh_runs ${errors ? `WHERE ${FAILED}` : ""} ORDER BY id DESC LIMIT 200`).all() as Run[];
  const last = s.db.prepare("SELECT * FROM refresh_runs ORDER BY id DESC LIMIT 1").get() as Run | undefined;
  const day = s.db.prepare(`SELECT COUNT(*) AS n, AVG(ms) AS ms, SUM(${FAILED}) AS errors FROM refresh_runs WHERE started_at >= ?`).get(new Date(Date.now() - 86_400_000).toISOString()) as { n: number; ms: number | null; errors: number };
  const secs = (ms: number) => (ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : ms < 120_000 ? `${Math.round(ms / 1000)} s` : `${(ms / 60_000).toFixed(1)} min`);
  const did = (r: Run) => [r.fetched !== null ? `${num(r.fetched)} fetched` : null, r.removed ? `${num(r.removed)} removed` : null,
    r.indexed !== null ? `${num(r.indexed)} indexed` : null, r.failed ? `${num(r.failed)} failed` : null].filter(Boolean).join(" · ");
  const body = `<h1>Sync log</h1><p class="sub">Each refresh syncs Zotero, indexes new or changed PDFs, scans upload-paper, and copies the Calibre candidates; it runs every ${num(s.config.refreshSeconds / 60)} min and on demand.
${last ? ` Last: ${esc(last.finished_at.slice(0, 16).replace("T", " "))}, ${secs(last.ms)}${last.error || (last.failed ?? 0) > 0 ? ", with errors" : ""}.` : " None yet since this log began."} Last 24 h: ${num(day.n)} runs${day.ms ? `, ${secs(day.ms)} on average` : ""}, ${num(day.errors ?? 0)} with errors (a stage's error, or PDFs that failed to index).</p>
<form class="filters" method="post" action="/admin/refresh"><button>Sync with Zotero now</button>
${errors ? '<a href="/admin/sync">Every run</a>' : '<a href="/admin/sync?errors=1">Only runs with errors</a>'}</form>
${runs.length ? `<div class="scroll"><table><thead><tr><th>Started</th><th>Why</th><th class="num">Took</th><th>Did</th><th>Log</th></tr></thead><tbody>${runs.map((r) =>
    `<tr><td class="note" style="white-space:nowrap">${esc(r.started_at.slice(0, 19).replace("T", " "))}</td><td>${esc(TRIGGERS[r.trigger] ?? r.trigger)}</td><td class="num">${secs(r.ms)}</td>
<td>${esc(did(r))}${r.error ? `<div class="bad-text">${esc(r.error)}</div>` : ""}</td>
<td>${r.log ? `<details><summary class="note">${num(r.log.split("\n").length)} lines</summary><pre style="white-space:pre-wrap;margin:4px 0 0;font-size:0.8rem">${esc(r.log)}</pre></details>` : ""}</td></tr>`).join("")}</tbody></table></div>`
    : `<p class="empty">${errors ? "No runs with errors." : "No runs logged yet: the first refresh after this version starts the log."}</p>`}`;
  return page(c, "Sync log", "/admin/sync", body, { css: `${FOLD_CSS}\n.bad-text { color: var(--danger); }` });
}
