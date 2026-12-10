import { type ReaderPagesResponse, readerParts, readerRange } from "@jmajerus/reader";
import { MAX_QUOTE } from "../anchors.js";
import { QuoteMcpError, readerQuotes } from "../quoteMcp.js";
import { type FileRow, type ItemRow, type Stores, ToolError, describe, files, resolvePaper } from "../papers.js";
import { type AdminContext, badge, page } from "./admin.js";
import { esc, num, paperText, scriptHash } from "./layout.js";

/**
 * Reading (PLAN.md, stage 3), in the admin area because a paper's text is never public:
 *
 *   /admin/papers/<key>            a paper: its details, collections, and PDFs, with links to both readers
 *   /admin/papers/<pdf>/read       the shared Reader (@jmajerus/reader) over a PDF's indexed text; given the
 *                                  paper's key, it opens the paper's first indexed PDF
 *   /admin/papers/<pdf>/pages      the Reader's JSON: ?start=&count= pages, with labels, sections, and outline,
 *                                  and the paper's quotes from quote-mcp to highlight
 *   POST /admin/papers/<pdf>/quotes  saves a selection to quote-mcp (src/quoteMcp.ts, src/server.ts)
 *   POST /admin/papers/<pdf>/quotes/<id>  moves a quote's ends there, to where its highlight's handles were dragged
 *
 * A highlight opens the quote in quote-mcp's admin (/admin/quotes/<id> redirects there), to edit or delete.
 * "Open in Zotero" links use the zotero:// scheme, which the desktop app answers.
 */

const READER = readerParts({
  path: "^/admin/papers/([^/]+)/read$",
  pagesUrl: "/admin/papers/{id}/pages",
  backUrl: "/admin/papers/{id}",
  saveUrl: "/admin/papers/{id}/quotes",
  adjustUrl: "/admin/papers/{id}/quotes/{quote}",
  quoteUrl: "/admin/quotes/{quote}",
  maxQuote: MAX_QUOTE,
  labels: { saved: "Saved quote #{id} in quote-mcp." },
});
/** The read page's CSP: the shared one, plus the Reader's own script and its fetches to this server. */
export const READER_CSP = `default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; script-src ${scriptHash(READER.script)}; connect-src 'self'; form-action 'self'; frame-ancestors 'none'`;

/** zotero://select and zotero://open-pdf take "library" for the user's own library, "groups/<id>" for a group's. */
const zoteroLibrary = (library: string) => (library.startsWith("groups/") ? library : "library");
const inZotero = (s: Stores, key: string) => `zotero://select/${zoteroLibrary(s.config.zotero.library)}/items/${encodeURIComponent(key)}`;
const pdfInZotero = (s: Stores, key: string) => `zotero://open-pdf/${zoteroLibrary(s.config.zotero.library)}/items/${encodeURIComponent(key)}`;

function lookup(s: Stores, id: string): ItemRow | null {
  try {
    return resolvePaper(s, decodeURIComponent(id));
  } catch (error) {
    if (error instanceof ToolError || error instanceof URIError) return null;
    throw error;
  }
}

const readable = (f: FileRow) => f.status === "indexed" && f.page_count !== null;

/** The collections a paper is in, by name with their parents ("Parent › Child"). */
function collectionsOf(s: Stores, key: string): string[] {
  const keys = s.db.prepare("SELECT value FROM items, json_each(items.data, '$.collections') WHERE items.key = ?").pluck().all(key) as string[];
  return keys.map((k) => collectionPath(s, k)).filter((p): p is string => p !== null).sort();
}

export function collectionPath(s: Stores, key: string): string | null {
  const get = s.db.prepare("SELECT name, parent_key FROM collections WHERE key = ?");
  const names: string[] = [];
  for (let k: string | null = key, depth = 0; k && depth < 20; depth++) {
    const row = get.get(k) as { name: string; parent_key: string | null } | undefined;
    if (!row) break;
    names.unshift(row.name);
    k = row.parent_key;
  }
  return names.length ? names.join(" › ") : null;
}

/**
 * A paper's abstract from its Zotero record, as paragraphs of plain text. Abstracts filed from Crossref carry JATS
 * markup (<jats:p>, <jats:italic>), so tags become paragraph breaks or nothing.
 */
export function abstractOf(s: Stores, key: string): string[] {
  const raw = s.db.prepare("SELECT json_extract(data, '$.abstractNote') FROM items WHERE key = ?").pluck().get(key);
  if (typeof raw !== "string") return [];
  const text = raw.replace(/<\/?(?:jats:)?(?:p|sec|title)\b[^>]*>/gi, "\n\n").replace(/<[^>]*>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&");
  return text.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, " ").trim()).filter(Boolean);
}

/** A paper's page, or null when there's no such paper. */
export function adminPaper(s: Stores, c: AdminContext, id: string): string | null {
  const item = lookup(s, id);
  if (!item) return null;
  const d = describe(item, s.config.zotero.library);
  const pdfs = files(s, item.key);
  const collections = collectionsOf(s, item.key);
  const abstract = abstractOf(s, item.key);
  const doi = d.doi?.replace(/^https?:\/\/(dx\.)?doi\.org\//i, "");
  const field = (label: string, value: string | null) => (value ? `<dt>${esc(label)}</dt><dd>${value}</dd>` : "");
  const body = `<p class="sub"><a href="/admin/papers">← Papers</a></p>
<h1>${esc(d.title || "(untitled)")}</h1>
<p class="sub">${esc(d.authors.join("; ") || "No authors")}${d.year ? ` · ${esc(d.year)}` : ""}</p>
<p>${pdfs.some(readable) ? `<a class="button" href="/admin/papers/${esc(pdfs.find(readable)!.attachment_key)}/read">Read</a> ` : ""}<a href="${esc(inZotero(s, item.key))}">Show in Zotero</a></p>
${abstract.length ? `<h2>Abstract</h2><div class="abstract">${abstract.map((para) => `<p>${esc(para)}</p>`).join("")}</div>` : ""}
<dl class="entry">
${field("Citekey", d.citekey ? `<code>${esc(d.citekey)}</code>` : null)}
${field("Type", esc(d.item_type))}
${field("Venue", d.venue ? esc(d.venue) : null)}
${field("Pages", d.pages ? esc(d.pages) : null)}
${field("DOI", doi ? `<a href="https://doi.org/${esc(doi)}">${esc(doi)}</a>` : null)}
${field("Collections", collections.length ? collections.map(esc).join("<br>") : null)}
${field("Zotero", `<code>${esc(d.key)}</code>`)}
</dl>
<h2>PDFs</h2>
${pdfs.length ? `<div class="scroll"><table><thead><tr><th>PDF</th><th>State</th><th class="num">Pages</th><th>Labels</th><th></th></tr></thead><tbody>${pdfs.map((f) =>
    `<tr><td><code>${esc(f.attachment_key)}</code>${f.filename ? `<div class="note">${esc(f.filename)}</div>` : ""}</td><td>${badge(f.status)}${f.error ? `<div class="note">${esc(f.error)}</div>` : ""}</td>
<td class="num">${f.page_count ?? ""}</td><td>${esc(f.label_source ?? "")}</td>
<td>${readable(f) ? `<a href="/admin/papers/${esc(f.attachment_key)}/read">Read</a> · ` : ""}<a href="${esc(pdfInZotero(s, f.attachment_key))}">Open in Zotero</a></td></tr>`).join("")}</tbody></table></div>`
    : '<p class="empty">No stored PDF in Zotero. The intake page lists papers with a free copy to attach.</p>'}`;
  return page(c, d.title || d.paper, "/admin/papers", body);
}

/** The PDF a read URL names: an attachment, or the paper's first readable PDF. */
export function readerTarget(s: Stores, id: string): { item: ItemRow; file: FileRow; redirect: boolean } | null {
  const item = lookup(s, id);
  if (!item) return null;
  const pdfs = files(s, item.key);
  const named = pdfs.find((f) => f.attachment_key === id);
  if (named) return readable(named) ? { item, file: named, redirect: false } : null;
  const first = pdfs.find(readable);
  return first ? { item, file: first, redirect: true } : null;
}

export type ReaderAnswer = { html: string } | { redirect: string } | { missing: string };

/** The Reader's page for a PDF, a redirect from a paper's key to its PDF's, or why there's nothing to read. */
export function readerPage(s: Stores, c: AdminContext, id: string): ReaderAnswer {
  const target = readerTarget(s, id);
  if (!target) {
    const item = lookup(s, id);
    return { missing: item ? `${paperText(item)} has no indexed PDF to read. Its page says why.` : `No paper ${id}.` };
  }
  if (target.redirect) return { redirect: `/admin/papers/${encodeURIComponent(target.file.attachment_key)}/read` };
  return { html: page(c, target.item.title || target.item.key, "/admin/papers", READER.body, { css: READER.css, script: READER.script }) };
}

/** What the Reader's script fetches: a range of pages, clamped, with the outline. Null when the PDF can't be read. */
export async function readerPages(s: Stores, id: string, params: URLSearchParams): Promise<ReaderPagesResponse | null> {
  const target = readerTarget(s, id);
  if (!target || target.redirect) return null;
  const key = target.file.attachment_key;
  const count = target.file.page_count!;
  const { start, end } = readerRange(count, params.get("start"), params.get("count"));
  const pages = (s.db.prepare("SELECT page_index, label, section, text FROM pages WHERE attachment_key = ? AND page_index BETWEEN ? AND ? ORDER BY page_index")
    .all(key, start - 1, end - 1) as { page_index: number; label: string | null; section: string | null; text: string }[])
    .map((p) => ({ page: p.page_index + 1, label: p.label, section: p.section, text: p.text }));
  const outline = (s.db.prepare("SELECT level, title, start_page FROM outline WHERE attachment_key = ? AND start_page IS NOT NULL ORDER BY ord")
    .all(key) as { level: number; title: string; start_page: number }[]).map((o) => ({ level: o.level, title: o.title, page: o.start_page + 1 }));
  const d = describe(target.item, s.config.zotero.library);
  return {
    title: d.title || d.paper, authors: d.authors, page_count: count, page_kind: "page", outline, start, end, pages,
    ...(await quotesFor(s, target.item.key, key, start - 1, end - 1)), citekey: d.citekey, zotero: pdfInZotero(s, key),
  };
}

/** The Reader's highlights: the paper's quotes from quote-mcp, or none, with why, when it can't be asked. */
async function quotesFor(s: Stores, item: string, attachment: string, from: number, to: number) {
  if (!s.config.quoteMcpUrl) return { quotes: [], quote_tags: [], quotes_error: "quote-mcp isn't set up here (PAPERS_QUOTE_MCP_URL)." };
  try {
    const { quotes, tags, site } = await readerQuotes(s, s.config.quoteMcpUrl, item, attachment, from, to);
    return { quotes, quote_tags: tags, ...(site ? { public_site: site } : {}) };
  } catch (error) {
    if (error instanceof QuoteMcpError) return { quotes: [], quote_tags: [], quotes_error: error.message };
    throw error;
  }
}

/** The collection filter's choices: every collection that holds a paper, by path, with how many. */
export function collectionChoices(s: Stores): { key: string; path: string; papers: number }[] {
  const counts = s.db.prepare(`SELECT value AS key, COUNT(*) AS papers FROM items, json_each(items.data, '$.collections')
    WHERE items.trashed = 0 GROUP BY value`).all() as { key: string; papers: number }[];
  return counts.map((c) => ({ ...c, path: collectionPath(s, c.key) })).filter((c): c is { key: string; path: string; papers: number } => c.path !== null)
    .sort((a, b) => a.path.localeCompare(b.path));
}

export const countLabel = (n: number) => `${num(n)} paper${n === 1 ? "" : "s"}`;
