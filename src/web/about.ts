import { statSync } from "node:fs";
import { DATA_SCHEMA, INDEX_SCHEMA } from "../db.js";
import { VERSION } from "../mcp.js";
import type { Stores } from "../papers.js";
import { type AdminContext, page } from "./admin.js";
import { esc, num } from "./layout.js";

/**
 * /admin/about: what this server runs and how it stands. Its version and deployment, its settings (never a password
 * or key), its stores' sizes, and whether each service it depends on answers.
 */

interface Probe { name: string; setting: string; url: string; up: boolean; status: number | null; ms: number | null; error?: string }

let cache: { at: number; probes: Probe[] } | null = null;

/** Each service papers-mcp uses, asked once with a 3 s limit; any HTTP answer below 500 counts as up. Cached 30 s. */
async function probes(s: Stores): Promise<Probe[]> {
  if (cache && Date.now() - cache.at < 30_000) return cache.probes;
  const c = s.config;
  const targets: [string, string, string | null, RequestInit?][] = [
    ["Zotero API", "PAPERS_ZOTERO_API", c.zotero.apiBase],
    ["holdings-mcp", "PAPERS_HOLDINGS_URL", c.holdingsUrl ? `${c.holdingsUrl}/health` : null],
    ["zotero-mcp", "PAPERS_ZOTERO_MCP_URL", c.zoteroMcpUrl],
    ["quote-mcp", "PAPERS_QUOTE_MCP_URL", c.quoteMcpUrl ? `${c.quoteMcpUrl}/health` : null],
    ["corpus-mcp", "PAPERS_CORPUS_URL", c.corpusUrl ? `${c.corpusUrl}/health` : null],
    ["WebDAV", "PAPERS_WEBDAV_URL", c.webdav?.url ?? null, c.webdav ? { method: "PROPFIND", headers: { depth: "0", authorization: `Basic ${Buffer.from(`${c.webdav.username}:${c.webdav.password}`).toString("base64")}` } } : undefined],
  ];
  const list = await Promise.all(targets.map(async ([name, setting, url, init]): Promise<Probe> => {
    if (!url) return { name, setting, url: "off", up: false, status: null, ms: null };
    const started = Date.now();
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(3000) });
      await res.body?.cancel();
      return { name, setting, url, up: res.status < 500, status: res.status, ms: Date.now() - started };
    } catch (error) {
      return { name, setting, url, up: false, status: null, ms: null, error: (error as Error).message };
    }
  }));
  cache = { at: Date.now(), probes: list };
  return list;
}

const size = (path: string) => {
  try {
    const bytes = statSync(path).size;
    return bytes > 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
  } catch {
    return "—";
  }
};

export async function adminAbout(s: Stores, c: AdminContext, deployed: unknown): Promise<string> {
  const cfg = s.config;
  const d = (deployed ?? {}) as { branch?: string; commit?: string; at?: string; dirty?: boolean };
  const up = process.uptime();
  const settings: [string, string, string][] = [
    ["Zotero library", "PAPERS_ZOTERO_LIBRARY", cfg.zotero.library],
    ["Zotero API", "PAPERS_ZOTERO_API", `${cfg.zotero.apiBase}${cfg.zotero.apiKey ? " (with a key)" : ""}`],
    ["WebDAV", "PAPERS_WEBDAV_URL", cfg.webdav ? `${cfg.webdav.url} as ${cfg.webdav.username}` : "off"],
    ["zotero-mcp, for filing from the intake page", "PAPERS_ZOTERO_MCP_URL", cfg.zoteroMcpUrl ?? "off"],
    ["holdings-mcp", "PAPERS_HOLDINGS_URL", cfg.holdingsUrl ?? "off"],
    ["quote-mcp", "PAPERS_QUOTE_MCP_URL", cfg.quoteMcpUrl ?? "off"],
    ["corpus-mcp, for the Calibre migration", "PAPERS_CORPUS_URL", cfg.corpusUrl ?? "off"],
    ["upload-paper folder", "PAPERS_UPLOAD_DIR", cfg.uploadDir ?? "off"],
    ["This server's LAN address", "PAPERS_SELF_URL", cfg.selfUrl],
    ["Staging collection", "PAPERS_STAGING_COLLECTION", cfg.stagingCollection],
    ["Refresh every", "PAPERS_REFRESH_SECONDS", `${num(cfg.refreshSeconds)} s`],
    ["Public catalogue", "PAPERS_PUBLIC", cfg.public.level === "none" ? "off" : `${cfg.public.level}${cfg.public.url ? `, ${cfg.public.url}` : ""}`],
    ["Contact email for lookups", "PAPERS_CONTACT_EMAIL", cfg.contactEmail ? "set" : "not set (lookups send none)"],
  ];
  const list = await probes(s);
  const body = `<h1>About</h1><p class="sub">papers-mcp ${esc(VERSION)}: search, read, and cite the papers in Zotero; intake of new ones.</p>
<div class="grid">
<div class="card"><h3>Running</h3><div class="rows">
<div><span>Version</span><span>${esc(VERSION)}</span></div>
<div><span>Deployed</span><span>${d.commit ? `<code>${esc(d.commit.slice(0, 7))}</code> on ${esc(d.branch ?? "?")}${d.dirty ? " (uncommitted changes)" : ""}` : "not recorded"}</span></div>
<div><span>At</span><span>${esc(d.at ? d.at.slice(0, 16).replace("T", " ") : "—")}</span></div>
<div><span>Up for</span><span>${up < 7200 ? `${Math.round(up / 60)} min` : up < 172_800 ? `${Math.round(up / 3600)} h` : `${Math.round(up / 86_400)} days`}</span></div>
<div><span>Node</span><span>${esc(process.version)}</span></div></div></div>
<div class="card"><h3>Stores</h3><div class="rows">
<div><span>Index (rebuildable), schema ${INDEX_SCHEMA}</span><span>${size(cfg.dbPath)}</span></div>
<div><span>Data (decisions, anchors), schema ${DATA_SCHEMA}</span><span>${size(cfg.dataDbPath)}</span></div></div></div>
</div>
<h2>Services</h2>
<div class="scroll"><table><thead><tr><th>Service</th><th>State</th><th>Address</th><th class="num">Answered in</th></tr></thead><tbody>${list.map((p) =>
    `<tr><td>${esc(p.name)}<div class="note">${esc(p.setting)}</div></td><td>${p.url === "off" ? '<span class="badge">off</span>' : p.up ? '<span class="badge good">up</span>' : '<span class="badge bad">down</span>'}${p.status ? ` <span class="note">${p.status}</span>` : ""}${p.error ? `<div class="note">${esc(p.error)}</div>` : ""}</td>
<td><code>${esc(p.url)}</code></td><td class="num">${p.ms === null ? "" : `${num(p.ms)} ms`}</td></tr>`).join("")}</tbody></table></div>
<h2>Settings</h2>
<div class="scroll"><table><thead><tr><th>Setting</th><th>Value</th></tr></thead><tbody>${settings.map(([label, name, value]) =>
    `<tr><td>${esc(label)}<div class="note">${esc(name)}</div></td><td><code>${esc(value)}</code></td></tr>`).join("")}</tbody></table></div>
<p class="note">Passwords and keys are never shown. Settings live in /etc/papers-mcp/env on the server.</p>`;
  return page(c, "About", "/admin/about", body);
}
