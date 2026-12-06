import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { FAVICON, esc, frame, num } from "../web/layout.js";
import { sitePath } from "./snapshot.js";

/**
 * The public catalogue of papers, read from the snapshot (src/public/snapshot.ts) and nothing else, so it can
 * show only what was published: bibliographic details, never text, pages, or files.
 *
 *   /                        counts, a search box, the latest additions, and the other sites
 *   /papers[?q=&type=&sort=] every paper, by author, year, or date added; q searches titles, authors, venues, citekeys, DOIs
 *   /papers/<key>            one paper's catalogue entry, with its DOI and links to it on other sites
 *   /site.json               this site, for other sites (version 1)
 *   /api/public/citekeys     each paper's citekey and Zotero item key, to the path of its page
 */

export interface PublicResponse { status: number; type: string; body: string; etag?: string; headers?: Record<string, string> }

interface Paper {
  key: string; citekey: string | null; item_type: string; title: string; authors: string; year: number | null; venue: string | null;
  volume: string | null; issue: string | null; pages: string | null; doi: string | null; added: string | null;
}

const PAGE = 50;
const TYPES: Record<string, string> = {
  journalArticle: "Journal article", conferencePaper: "Conference paper", report: "Report", preprint: "Preprint", thesis: "Thesis", bookSection: "Book chapter",
};
const SORTS: Record<string, [string, string]> = {
  author: ["Author", "sort"], year: ["Year", "year DESC NULLS LAST, sort"], added: ["Recently added", "added DESC NULLS LAST, sort"],
};

const authorsOf = (p: Pick<Paper, "authors">) => (JSON.parse(p.authors) as string[]);
const byline = (p: Paper) => {
  const a = authorsOf(p);
  return a.length > 3 ? `${a.slice(0, 3).join("; ")} et al.` : a.join("; ");
};
const paperHref = (key: string) => `/papers/${encodeURIComponent(key)}`;

function meta(db: Database.Database, key: string): string {
  return (db.prepare("SELECT value FROM meta WHERE key = ?").pluck().get(key) as string | undefined) ?? "";
}

function page(db: Database.Database, title: string | null, current: string, body: string, preview: boolean): string {
  return frame({
    site: meta(db, "title") || "Papers", title, current,
    nav: [["Home", "/"], ["Papers", "/papers"]],
    banner: preview ? '<div class="preview-banner">Preview of the public catalogue: visitors don\'t see this bar. <a href="/admin">Admin</a></div>' : undefined,
  }, body);
}

const searchForm = (q = "", type = "", sort = "") => `<form class="filters" method="get" action="/papers">
<input type="search" name="q" value="${esc(q)}" placeholder="Title, author, journal, citekey, or DOI" aria-label="Search the papers">
<select name="type" aria-label="Type"><option value="">All types</option>${Object.entries(TYPES).map(([k, v]) => `<option value="${k}"${k === type ? " selected" : ""}>${v}</option>`).join("")}</select>
${sort ? `<input type="hidden" name="sort" value="${esc(sort)}">` : ""}<button>Search</button></form>`;

function list(papers: Paper[]): string {
  if (!papers.length) return '<p class="empty">No papers.</p>';
  return `<ul class="papers">${papers.map((p) => `<li><a href="${paperHref(p.key)}">${esc(p.title)}</a>${p.year ? ` <span class="count">(${p.year})</span>` : ""}
<div class="by">${esc(byline(p))}${p.venue ? ` · <em>${esc(p.venue)}</em>` : ""}</div></li>`).join("")}</ul>`;
}

function home(db: Database.Database, preview: boolean): string {
  const total = db.prepare("SELECT COUNT(*) FROM papers").pluck().get() as number;
  const types = db.prepare("SELECT item_type, COUNT(*) AS n FROM papers GROUP BY item_type ORDER BY n DESC").all() as { item_type: string; n: number }[];
  const latest = db.prepare("SELECT * FROM papers ORDER BY added DESC NULLS LAST LIMIT 10").all() as Paper[];
  const sites = db.prepare("SELECT url, name FROM sites ORDER BY name").all() as { url: string; name: string }[];
  const holdings = meta(db, "holdings");
  const body = `<h1>${esc(meta(db, "title") || "Papers")}</h1>
<p class="sub">${num(total)} papers: ${types.map((t) => `<a href="/papers?type=${t.item_type}">${num(t.n)} ${esc((TYPES[t.item_type] ?? t.item_type).toLowerCase())}${t.n === 1 ? "" : "s"}</a>`).join(", ")}.</p>
${searchForm()}
<h2>Recently added</h2>${list(latest)}<p><a href="/papers">All papers</a></p>
${sites.length || holdings ? `<h2>Elsewhere</h2><ul>${holdings ? `<li><a href="${esc(holdings)}">Holdings</a>: every work in the library, in whatever form</li>` : ""}${sites.map((x) => `<li><a href="${esc(x.url)}">${esc(x.name)}</a></li>`).join("")}</ul>` : ""}`;
  return page(db, null, "/", body, preview);
}

function papers(db: Database.Database, params: URLSearchParams, preview: boolean): string {
  const q = (params.get("q") ?? "").trim().slice(0, 200);
  const type = TYPES[params.get("type") ?? ""] ? params.get("type")! : "";
  const sort = SORTS[params.get("sort") ?? ""] ? params.get("sort")! : "author";
  const offset = Math.max(0, Math.floor(Number(params.get("offset")) || 0));
  const where: string[] = [];
  const args: unknown[] = [];
  for (const word of q.split(/\s+/).filter(Boolean).slice(0, 8)) {
    const like = `%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push("(title LIKE ? ESCAPE '\\' OR authors LIKE ? ESCAPE '\\' OR venue LIKE ? ESCAPE '\\' OR citekey LIKE ? ESCAPE '\\' OR doi LIKE ? ESCAPE '\\')");
    args.push(like, like, like, like, like);
  }
  if (type) {
    where.push("item_type = ?");
    args.push(type);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = db.prepare(`SELECT COUNT(*) FROM papers ${clause}`).pluck().get(...args) as number;
  const rows = db.prepare(`SELECT * FROM papers ${clause} ORDER BY ${SORTS[sort][1]} LIMIT ? OFFSET ?`).all(...args, PAGE, offset) as Paper[];
  const link = (changes: Record<string, string | number>) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({ q, type, sort, offset: 0, ...changes })) if (v && !(k === "sort" && v === "author")) p.set(k, String(v));
    return `/papers${p.size ? `?${p}` : ""}`;
  };
  const sorts = Object.entries(SORTS).map(([k, [label]]) => k === sort ? `<strong>${label}</strong>` : `<a href="${esc(link({ sort: k }))}">${label}</a>`).join(" · ");
  const pager = total > PAGE ? `<div class="pager">${offset > 0 ? `<a href="${esc(link({ offset: Math.max(0, offset - PAGE) }))}">Previous</a>` : ""}
<span class="count">${num(offset + 1)}–${num(Math.min(total, offset + PAGE))} of ${num(total)}</span>${offset + PAGE < total ? `<a href="${esc(link({ offset: offset + PAGE }))}">Next</a>` : ""}</div>` : "";
  const body = `<h1>Papers</h1><p class="sub">${num(total)} ${q || type ? "matching" : "in all"}. Sort: ${sorts}</p>${searchForm(q, type, sort === "author" ? "" : sort)}${list(rows)}${pager}`;
  return page(db, "Papers", "/papers", body, preview);
}

function entry(db: Database.Database, key: string, preview: boolean): string | null {
  const p = db.prepare("SELECT * FROM papers WHERE key = ?").get(key) as Paper | undefined;
  if (!p) return null;
  const links = db.prepare("SELECT s.name, s.url, l.path FROM links l JOIN sites s ON s.url = l.site_url WHERE l.paper_key = ? ORDER BY s.name").all(key) as { name: string; url: string; path: string }[];
  const holdings = meta(db, "holdings");
  const library = meta(db, "library");
  const issue = [p.volume, p.issue ? `(${p.issue})` : null].filter(Boolean).join(" ");
  const rows: [string, string][] = [
    ["Authors", esc(authorsOf(p).join("; ")) || "–"],
    ["Type", esc(TYPES[p.item_type] ?? p.item_type)],
    ...(p.venue ? [["Published in", `<em>${esc(p.venue)}</em>${issue ? ` ${esc(issue)}` : ""}`] as [string, string]] : []),
    ...(p.year ? [["Year", String(p.year)] as [string, string]] : []),
    ...(p.pages ? [["Pages", esc(p.pages)] as [string, string]] : []),
    ...(p.doi ? [["DOI", `<a href="https://doi.org/${esc(p.doi.replace(/^https?:\/\/(dx\.)?doi\.org\//i, ""))}">${esc(p.doi)}</a>`] as [string, string]] : []),
    ...(p.citekey ? [["Citekey", `<code>${esc(p.citekey)}</code>`] as [string, string]] : []),
  ];
  const elsewhere = [
    ...(holdings && library ? [`<li><a href="${esc(`${holdings.replace(/\/$/, "")}/?key=${encodeURIComponent(`zotero:${library}/${p.key}`).replace(/%3A/g, ":").replace(/%2F/g, "/")}`)}">Holdings</a>: every copy of this work</li>`] : []),
    // Checked again here, so even a snapshot written before the check can't link off a site's origin.
    ...links.filter((l) => sitePath(l.path)).map((l) => `<li><a href="${esc(new URL(l.path, `${l.url}/`).toString())}">${esc(l.name)}</a></li>`),
  ];
  const body = `<p class="note"><a href="/papers">Papers</a></p><h1>${esc(p.title)}</h1>
<dl class="entry">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>
${elsewhere.length ? `<h2>Elsewhere</h2><ul>${elsewhere.join("")}</ul>` : ""}`;
  return page(db, p.title, "/papers", body, preview);
}

const html = (body: string): PublicResponse => ({ status: 200, type: "text/html; charset=utf-8", body });
const json = (value: unknown): PublicResponse => ({ status: 200, type: "application/json", body: JSON.stringify(value), headers: { "access-control-allow-origin": "*" } });

/** The catalogue's paths: the only ones open without sign-in through the tunnel. */
export function isPublicPath(pathname: string): boolean {
  const path = pathname.replace(/\/+$/, "") || "/";
  return path === "/" || path === "/favicon.svg" || path === "/papers" || path.startsWith("/papers/") || path === "/site.json" || path === "/api/public/citekeys";
}

/** A public page, or null when the path isn't one. db is null until the first snapshot is built. */
export function renderPublic(db: Database.Database | null, url: URL, preview = false): PublicResponse | null {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (path === "/favicon.svg") return { status: 200, type: "image/svg+xml", body: FAVICON, headers: { "cache-control": "public, max-age=86400" } };
  if (!isPublicPath(path)) return null;
  if (!db) return { status: 503, type: "text/plain; charset=utf-8", body: "The catalogue hasn't been built yet." };
  let out: PublicResponse | null;
  if (path === "/") out = html(home(db, preview));
  else if (path === "/papers") out = html(papers(db, url.searchParams, preview));
  else if (path === "/site.json") {
    out = json({ version: 1, name: meta(db, "title") || "Papers", kind: "papers", url: meta(db, "url"), level: "catalogue", citekeys: "/api/public/citekeys" });
  } else if (path === "/api/public/citekeys") {
    const rows = db.prepare("SELECT key, citekey FROM papers").all() as { key: string; citekey: string | null }[];
    const library = meta(db, "library");
    out = json({
      citekeys: Object.fromEntries(rows.filter((r) => r.citekey).map((r) => [r.citekey, paperHref(r.key)])),
      zotero_keys: Object.fromEntries(rows.map((r) => [`${library}/${r.key}`, paperHref(r.key)])),
    });
  } else {
    let key: string;
    try {
      key = decodeURIComponent(path.slice("/papers/".length));
    } catch {
      key = "";
    }
    const body = entry(db, key, preview);
    out = body ? html(body) : { status: 404, type: "text/html; charset=utf-8", body: page(db, "Not found", "", '<h1>Not found</h1><p>No such paper. <a href="/papers">All papers</a></p>', preview) };
  }
  const etag = `"${createHash("sha256").update(`${meta(db, "hash")}\u0000${url.pathname}${url.search}\u0000${preview}`).digest("hex").slice(0, 32)}"`;
  return { ...out, etag };
}
