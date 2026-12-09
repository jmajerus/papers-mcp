import type { Stores } from "../papers.js";
import { PUBLIC_WORDS, publicLabel } from "@jmajerus/reader";
import type { PublicFlags } from "../quoteMcp.js";
import { type AdminContext, page } from "./admin.js";
import { esc, num, paperName } from "./layout.js";

/**
 * /admin/quotes: every quote-mcp quote anchored in a paper here (src/anchors.ts), 200 to a page, orphaned ones first: their words
 * aren't in the paper's PDF any more, so quote-mcp can't show where they are. Each opens the Reader at its page,
 * and its quote in quote-mcp's admin (/admin/quotes/<id> redirects there). Read-only: quotes are edited in quote-mcp.
 * Whether quote-mcp's public site shows a quote is asked of quote-mcp on each view (pub): a public quote's row is
 * faintly shaded and says "public"; a held one says why. Public means in the site as last built (its level "quotes";
 * "catalogue" and "none" show no quotes' words); a quote tagged or promoted since says it changes at the next build.
 * The words are @jmajerus/reader's publicLabel, which the Reader and quote-mcp's lists use too.
 * Without quote-mcp's answer, or for a quote it doesn't have, neither is shown.
 */

interface Anchor { quote_id: number; item_key: string; attachment_key: string; start_page: number; page_label: string | null; end_page_label: string | null; section: string | null; text: string; status: string; updated_at: string }

/** A quote's place on quote-mcp's public site, in the suite's words (@jmajerus/reader's publicLabel); null with no answer at all. */
function labelOf(pub: PublicFlags | null, id: number): { text: string; isPublic: boolean } | null {
  return pub ? publicLabel(pub.quotes.get(id) ?? null, pub.site) : null;
}
const isPrivate = (l: { text: string } | null) => !!l && l.text.startsWith(`${PUBLIC_WORDS.private} `);

const QUOTES_CSS = `
:root { --public-bg: #f1f6fb; }
@media (prefers-color-scheme: dark) { :root { --public-bg: #1f2a36; } }
tr.public td { background: var(--public-bg); }`;

const option = (value: string, label: string, selected: boolean) => `<option value="${esc(value)}"${selected ? " selected" : ""}>${esc(label)}</option>`;

export function adminQuotes(s: Stores, c: AdminContext, params: URLSearchParams, pub: PublicFlags | null = null): string {
  const status = ["verified", "orphaned"].includes(params.get("status") ?? "") ? params.get("status")! : "";
  const vis = pub && ["public", "private"].includes(params.get("vis") ?? "") ? params.get("vis")! : "";
  const q = (params.get("q") ?? "").trim().slice(0, 200);
  const paper = (params.get("paper") ?? "").trim().slice(0, 40);
  const all = s.data.prepare(`SELECT quote_id, item_key, attachment_key, start_page, page_label, end_page_label, section, text, status, updated_at FROM anchors
    ORDER BY status = 'orphaned' DESC, updated_at DESC`).all() as Anchor[];
  const items = new Map((s.db.prepare("SELECT key, citekey, title, year, venue FROM items").all() as { key: string; citekey: string | null; title: string; year: number | null; venue: string | null }[]).map((i) => [i.key, i]));
  const list = all.filter((a) => (!status || a.status === status) && (!paper || a.item_key === paper) && (!vis || (vis === "public" ? labelOf(pub, a.quote_id)?.isPublic : isPrivate(labelOf(pub, a.quote_id))))
    && (!q || a.text.toLowerCase().includes(q.toLowerCase()) || (items.get(a.item_key)?.title ?? "").toLowerCase().includes(q.toLowerCase())));
  const orphaned = all.filter((a) => a.status === "orphaned").length;
  const papers = new Set(all.map((a) => a.item_key)).size;
  const PER_PAGE = 200;
  const pages = Math.max(1, Math.ceil(list.length / PER_PAGE));
  const at = Math.min(pages, Math.max(1, Number.parseInt(params.get("page") ?? "1", 10) || 1));
  const shown = list.slice((at - 1) * PER_PAGE, at * PER_PAGE);
  const keep = (extra: Record<string, string>) => `/admin/quotes?${esc(new URLSearchParams({ ...(status ? { status } : {}), ...(vis ? { vis } : {}), ...(q ? { q } : {}), ...extra }).toString())}`;
  const shownPublic = pub?.site === "quotes" ? all.filter((a) => labelOf(pub, a.quote_id)?.isPublic).length : 0;
  const publicNote = !pub ? "Whether each is on the public site: quote-mcp didn't say."
    : pub.site !== "quotes" ? (pub.builtAt ? "quote-mcp's public site shows no quotes' words." : "quote-mcp's public site isn't built yet.")
      : `${num(shownPublic)} on quote-mcp's public site (shaded)${pub.builtAt ? `, as of its last build, ${esc(pub.builtAt.slice(0, 10))}` : ""}.`;
  const pager = () => (pages > 1 ? ` Page ${num(at)} of ${num(pages)}:${at > 1 ? ` <a href="${keep({ ...(paper ? { paper } : {}), page: String(at - 1) })}">earlier</a>` : ""}${at < pages ? ` <a href="${keep({ ...(paper ? { paper } : {}), page: String(at + 1) })}">later</a>` : ""}` : "");
  const body = `<h1>Quotes</h1><p class="sub">${num(all.length)} quotes from quote-mcp anchored in ${num(papers)} papers; ${num(orphaned)} orphaned (their words aren't in the paper's PDF any more). ${publicNote}
Quotes are saved from the Reader or with quote-mcp's add_quote, and edited in quote-mcp.</p>
<form class="filters" method="get"><input type="search" name="q" value="${esc(q)}" placeholder="Words in the quote or the paper's title" aria-label="Search">
<select name="status" aria-label="State">${option("", "Every quote", !status)}${option("orphaned", "Orphaned", status === "orphaned")}${option("verified", "Found in the PDF", status === "verified")}</select>
${pub?.site === "quotes" ? `<select name="vis" aria-label="Public site">${option("", "Public or not", !vis)}${option("public", "On the public site", vis === "public")}${option("private", "Not on it", vis === "private")}</select>` : ""}
${paper ? `<input type="hidden" name="paper" value="${esc(paper)}">` : ""}<button>Show</button>${paper ? ` <a href="${keep({})}">Every paper</a>` : ""}</form>
${list.length ? `<p class="note">${list.length > PER_PAGE ? `${num((at - 1) * PER_PAGE + 1)}–${num((at - 1) * PER_PAGE + shown.length)} of ` : ""}${num(list.length)} shown.${pager()}</p>
<div class="scroll"><table><thead><tr><th>Quote</th><th>Paper</th><th>Words</th><th>State</th></tr></thead><tbody>${shown.map((a) => {
    const item = items.get(a.item_key);
    // The section's path without the paper's own title at its head: the Paper column shows that already.
    const section = a.section && item?.title && a.section.startsWith(`${item.title} › `) ? a.section.slice(item.title.length + 3) : a.section;
    const pages = a.page_label ? `p. ${esc(a.page_label)}${a.end_page_label && a.end_page_label !== a.page_label ? `–${esc(a.end_page_label)}` : ""}` : "";
    const label = labelOf(pub, a.quote_id);
    const where = label ? `<div class="note">${esc(label.text)}</div>` : "";
    return `<tr${label?.isPublic ? ' class="public"' : ""}><td><a href="/admin/quotes/${a.quote_id}">#${a.quote_id}</a></td>
<td><a href="/admin/papers/${esc(encodeURIComponent(a.item_key))}">${item ? paperName({ key: a.item_key, citekey: item.citekey, title: item.title }) : `<span class="note">not in the index (${esc(a.item_key)})</span>`}</a><div class="note">${esc(item?.title ?? "")}</div><a class="note" href="${keep({ paper: a.item_key })}">its quotes</a></td>
<td>“${esc(a.text.length > 400 ? `${a.text.slice(0, 400)}…` : a.text)}”
<div class="note"><a href="/admin/papers/${esc(encodeURIComponent(a.attachment_key))}/read?page=${a.start_page + 1}">${pages || `file p. ${a.start_page + 1}`}</a>${section ? ` · ${esc(section)}` : ""}</div></td>
<td>${a.status === "orphaned" ? '<span class="badge bad">orphaned</span>' : '<span class="badge good">found</span>'}${where}<div class="note">${esc(a.updated_at.slice(0, 10))}</div></td></tr>`;
  }).join("")}</tbody></table></div>${pages > 1 ? `<p class="note">${pager()}</p>` : ""}` : '<p class="empty">No quotes match.</p>'}`;
  return page(c, "Quotes", "/admin/quotes", body, { css: QUOTES_CSS });
}
