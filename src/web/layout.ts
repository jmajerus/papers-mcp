import { createHash } from "node:crypto";

/**
 * The frame every page shares, admin and public: the suite's theme tokens (as corpus-mcp's admin and
 * catalogue use them), a top bar with navigation, and the favicon. Pages are plain HTML strings.
 */

/** Stacked pages with a folded corner, on the suite's blue. */
export const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <title>Papers</title>
  <rect width="64" height="64" rx="14" fill="#155b91"/>
  <path d="M22 12H40L49 21V48H22Z" fill="#c9d7e6"/>
  <path d="M16 17H34L43 26V53H16Z" fill="#f8fafc"/>
  <path d="M34 17V26H43" fill="#c9d7e6"/>
  <path d="M21 33H38M21 39H38M21 45H32" stroke="#155b91" stroke-width="3" stroke-linecap="round"/>
</svg>`;

export const CSS = `
:root {
  --bg: #f7f7f5; --surface: #ffffff; --text: #1d1d1b; --muted: #6b6b66; --border: #dedcd6; --grid: #ecebe7;
  --accent: #2f5d8a; --accent-text: #ffffff; --ok: #2e7d4f; --warn: #a15c07; --danger: #b3261e;
  --ok-bg: #e6f3eb; --warn-bg: #fdf1e0; --danger-bg: #fbeae8; --chip: #eef2f7; --chip-text: #23405e; --code: #f0efeb;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #161615; --surface: #1f1f1d; --text: #ecebe6; --muted: #a3a29b; --border: #3a3935; --grid: #2c2c29;
    --accent: #7fb0e0; --accent-text: #0f1a24; --ok: #6cc290; --warn: #e0a85a; --danger: #f08a82;
    --ok-bg: #1d3326; --warn-bg: #3a2c18; --danger-bg: #3a2220; --chip: #233142; --chip-text: #cfe0f2; --code: #262624;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
a { color: var(--accent); }
.topbar { background: var(--surface); border-bottom: 1px solid var(--border); }
.topbar-inner { max-width: 1200px; margin: 0 auto; padding: 10px 16px; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 16px; }
.brand { font-weight: 700; margin-right: 8px; color: inherit; text-decoration: none; }
.nav { display: flex; flex-wrap: wrap; gap: 2px; flex: 1; }
.nav a { color: var(--text); text-decoration: none; padding: 4px 10px; border-radius: 6px; font-size: 0.92rem; }
.nav a:hover { background: var(--bg); }
.nav a[aria-current="page"] { background: var(--chip); color: var(--chip-text); font-weight: 600; }
.who { font-size: 0.85rem; color: var(--muted); }
main { max-width: 1200px; margin: 0 auto; padding: 20px 16px 64px; }
h1 { font-size: 1.35rem; margin: 0 0 4px; }
h2 { font-size: 1.02rem; margin: 26px 0 10px; }
.sub { color: var(--muted); margin: 0 0 16px; font-size: 0.92rem; }
.note { color: var(--muted); font-size: 0.86rem; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 12px; }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 14px; }
.card h3 { font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); margin: 0 0 6px; font-weight: 600; }
.big { font-size: 1.6rem; font-weight: 600; font-variant-numeric: tabular-nums; }
.rows { font-size: 0.88rem; margin-top: 6px; }
.rows div { display: flex; justify-content: space-between; gap: 8px; }
.scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 0.88rem; background: var(--surface); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
th, td { text-align: left; padding: 7px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
th { color: var(--muted); font-weight: 600; white-space: nowrap; }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
tr:last-child td { border-bottom: 0; }
code { font-size: 0.85rem; }
.chip { display: inline-block; background: var(--chip); color: var(--chip-text); border-radius: 6px; padding: 1px 8px; margin: 1px 4px 1px 0; font-size: 0.82rem; overflow-wrap: anywhere; }
.badge { display: inline-block; border-radius: 6px; padding: 1px 8px; font-size: 0.8rem; white-space: nowrap; border: 1px solid var(--border); }
.badge.good { background: var(--ok-bg); border-color: transparent; }
.badge.warn { background: var(--warn-bg); border-color: transparent; }
.badge.bad { background: var(--danger-bg); border-color: transparent; }
.filters { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 14px 0; }
input[type=search], select { border: 1px solid var(--border); border-radius: 6px; padding: 6px 8px; background: var(--bg); color: var(--text); font: inherit; font-size: 0.9rem; min-width: 0; }
input[type=search] { flex: 1; max-width: 32rem; }
.abstract { max-width: 72ch; line-height: 1.55; }
a.button { display: inline-block; border-radius: 6px; padding: 6px 14px; background: var(--accent); color: var(--accent-text); text-decoration: none; font-size: 0.9rem; }
button { border: 1px solid var(--border); border-radius: 6px; padding: 6px 12px; cursor: pointer; font: inherit; font-size: 0.9rem; background: var(--surface); color: var(--text); }
.empty { color: var(--muted); padding: 20px 0; }
.papers { list-style: none; padding: 0; margin: 0; }
.papers li { padding: 8px 0; border-bottom: 1px solid var(--grid); }
.papers .by { color: var(--muted); font-size: 0.9rem; }
.count { color: var(--muted); font-size: 0.85rem; font-variant-numeric: tabular-nums; }
dl.entry { display: grid; grid-template-columns: max-content 1fr; gap: 6px 16px; margin: 16px 0; }
dl.entry dt { color: var(--muted); }
dl.entry dd { margin: 0; overflow-wrap: anywhere; }
.pager { display: flex; gap: 12px; margin: 14px 0; }
.how { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 10px 14px; font-size: 0.9rem; }
.preview-banner { background: var(--warn-bg); border-bottom: 1px solid var(--border); padding: 8px 16px; text-align: center; font-size: 0.9rem; }
`;

export const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
export const num = (n: number) => n.toLocaleString("en");

/** A title cut for a list: the part before any subtitle, at most about 40 characters, at a word. */
export function shortTitle(title: string | null | undefined, max = 40): string {
  const t = String(title ?? "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  if (!t) return "Untitled";
  const main = t.split(/[:?!]\s|\.\s/)[0];
  return main.length <= max ? main : `${main.slice(0, max).replace(/\s+\S*$/, "")}…`;
}

type Named = { key: string; citekey?: string | null; title?: string | null };

/**
 * A paper as a person reads it: its citekey, or for a paper without one its short title, with the Zotero key in
 * brackets for debugging. Never the key alone.
 */
export function paperName(p: Named): string {
  return p.citekey ? `<code>${esc(p.citekey)}</code>` : `${esc(shortTitle(p.title))} <span class="note">(${esc(p.key)})</span>`;
}

/** paperName as plain text, for messages. */
export const paperText = (p: Named) => (p.citekey ? p.citekey : `"${shortTitle(p.title)}" (${p.key})`);

export interface Frame {
  site: string;
  title: string | null;
  nav: [label: string, href: string][];
  current: string;
  banner?: string;
  who?: string;
  /** Extra CSS, after the shared CSS. */
  css?: string;
  /** A script for the end of the body; the page's CSP must allow it (scriptHash). */
  script?: string;
}

/** The CSP source that allows exactly this inline script. */
export const scriptHash = (script: string) => `'sha256-${createHash("sha256").update(script).digest("base64")}'`;

/** A whole page: the top bar with the site's name and navigation, then the body. */
export function frame(f: Frame, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${f.title ? `${esc(f.title)} · ` : ""}${esc(f.site)}</title><link rel="icon" type="image/svg+xml" href="/favicon.svg"><style>${CSS}${f.css ?? ""}</style></head><body>
<header class="topbar"><div class="topbar-inner"><a class="brand" href="${esc(f.nav[0]?.[1] ?? "/")}">${esc(f.site)}</a><nav class="nav">
${f.nav.map(([label, href]) => `<a href="${esc(href)}"${href === f.current ? ' aria-current="page"' : ""}>${esc(label)}</a>`).join("")}
</nav>${f.who ? `<span class="who">${esc(f.who)}</span>` : ""}</div></header>${f.banner ?? ""}<main>${body}</main>${f.script ? `<script>${f.script}</script>` : ""}</body></html>`;
}
