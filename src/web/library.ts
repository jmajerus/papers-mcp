import { keylessPapers, offRulePapers } from "../citekeys.js";
import type { Stores } from "../papers.js";
import { type AdminContext, JOURNAL, badge, page } from "./admin.js";
import { esc, num, paperName } from "./layout.js";

/**
 * The admin's library pages, all read-only:
 *
 *   /admin/journals      every journal with its papers, PDFs, and years; each links to the papers list filtered to it
 *   /admin/collections   Zotero's collection tree with paper and PDF counts
 *   /admin/citekeys      papers without a citekey, and citekeys two papers share
 *   /admin/health        what needs fixing: PDFs not indexed, page labels that are file positions, missing
 *                        metadata, and duplicates (same DOI, same title, same file)
 */

const PDF = `EXISTS (SELECT 1 FROM attachments a WHERE a.parent_key = i.key AND a.trashed = 0 AND a.content_type = 'application/pdf'
  AND a.link_mode IN ('imported_file', 'imported_url'))`;
const INDEXED = `EXISTS (SELECT 1 FROM attachments a JOIN files f ON f.attachment_key = a.key WHERE a.parent_key = i.key AND a.trashed = 0 AND f.status = 'indexed')`;

const papersHref = (params: Record<string, string>) => `/admin/papers?${esc(new URLSearchParams({ show: "all", ...params }).toString())}`;
const paperLink = (key: string, citekey: string | null, title: string | null) => `<a href="/admin/papers/${esc(encodeURIComponent(key))}">${paperName({ key, citekey, title })}</a>`;
const option = (value: string, label: string, selected: boolean) => `<option value="${esc(value)}"${selected ? " selected" : ""}>${esc(label)}</option>`;

const JOURNAL_SORT: Record<string, [string, string]> = {
  papers: ["Most papers", "papers DESC, name COLLATE NOCASE"],
  name: ["Name", "name COLLATE NOCASE"],
  newest: ["Newest paper", "last_year IS NULL, last_year DESC, name COLLATE NOCASE"],
  pdfs: ["Most without a PDF", "papers - with_pdf DESC, name COLLATE NOCASE"],
};

export function adminJournals(s: Stores, c: AdminContext, params: URLSearchParams): string {
  const q = (params.get("q") ?? "").trim().slice(0, 200);
  const sort = JOURNAL_SORT[params.get("sort") ?? ""] ? params.get("sort")! : "papers";
  const rows = s.db.prepare(`SELECT ${JOURNAL} AS k,
      (SELECT v.venue FROM items v WHERE v.trashed = 0 AND lower(trim(v.venue)) = ${JOURNAL} GROUP BY v.venue ORDER BY COUNT(*) DESC, v.venue = trim(v.venue) DESC, v.venue LIMIT 1) AS name,
      COUNT(*) AS papers, SUM(${PDF}) AS with_pdf, SUM(${INDEXED}) AS searchable, MIN(i.year) AS first_year, MAX(i.year) AS last_year,
      COUNT(DISTINCT i.venue) AS spellings, group_concat(DISTINCT i.item_type) AS types
    FROM items i WHERE i.trashed = 0 AND i.venue IS NOT NULL AND trim(i.venue) != '' GROUP BY ${JOURNAL}
    ORDER BY ${JOURNAL_SORT[sort][1]}`).all() as { k: string; name: string; papers: number; with_pdf: number; searchable: number; first_year: number | null;
      last_year: number | null; spellings: number; types: string }[];
  const shown = q ? rows.filter((r) => r.name.toLowerCase().includes(q.toLowerCase())) : rows;
  const none = s.db.prepare("SELECT COUNT(*) FROM items i WHERE i.trashed = 0 AND (i.venue IS NULL OR trim(i.venue) = '')").pluck().get() as number;
  const spellings = (k: string) => s.db.prepare(`SELECT i.venue, COUNT(*) AS n FROM items i WHERE i.trashed = 0 AND ${JOURNAL} = ? GROUP BY i.venue ORDER BY n DESC`).all(k) as { venue: string; n: number }[];
  const body = `<h1>Journals</h1><p class="sub">${num(rows.length)} journals and other venues (proceedings, publishers of reports, universities of theses); ${num(none)} papers have none. Names that differ only in case or spacing count as one.</p>
<form class="filters" method="get"><input type="search" name="q" value="${esc(q)}" placeholder="Journal" aria-label="Journal">
<select name="sort" aria-label="Sort">${Object.entries(JOURNAL_SORT).map(([k, [label]]) => option(k, label, k === sort)).join("")}</select><button>Show</button>
<a href="/admin/papers?show=all&amp;sort=journal&amp;group=journal">All papers grouped by journal</a></form>
${shown.length ? `<div class="scroll"><table><thead><tr><th>Journal</th><th class="num">Papers</th><th class="num">With a PDF</th><th class="num">Searchable</th><th>Years</th><th>Types</th></tr></thead><tbody>${shown.map((r) =>
    `<tr><td><a href="${papersHref({ venue: r.name })}">${esc(r.name)}</a>${r.spellings > 1 ? `<div class="note">Also written: ${spellings(r.k).filter((v) => v.venue !== r.name).map((v) => `${esc(v.venue)} (${num(v.n)})`).join("; ")}</div>` : ""}</td>
<td class="num">${num(r.papers)}</td><td class="num">${num(r.with_pdf)}</td><td class="num">${num(r.searchable)}</td>
<td>${r.first_year === null ? "" : r.first_year === r.last_year ? esc(r.first_year) : `${esc(r.first_year)}–${esc(r.last_year)}`}</td><td class="note">${esc(r.types.split(",").join(", "))}</td></tr>`).join("")}</tbody></table></div>`
    : '<p class="empty">No journals match.</p>'}`;
  return page(c, "Journals", "/admin/journals", body);
}

export function adminCollections(s: Stores, c: AdminContext): string {
  const cols = s.db.prepare("SELECT key, name, parent_key FROM collections").all() as { key: string; name: string; parent_key: string | null }[];
  const counts = new Map((s.db.prepare(`SELECT value AS key, COUNT(*) AS papers, SUM(${PDF}) AS with_pdf FROM items i, json_each(i.data, '$.collections')
    WHERE i.trashed = 0 GROUP BY value`).all() as { key: string; papers: number; with_pdf: number }[]).map((r) => [r.key, r]));
  const children = new Map<string | null, typeof cols>();
  const known = new Set(cols.map((k) => k.key));
  for (const k of cols) {
    const parent = k.parent_key && known.has(k.parent_key) ? k.parent_key : null;
    children.set(parent, [...(children.get(parent) ?? []), k]);
  }
  // Papers anywhere below a collection, each counted once.
  const below = (key: string): Set<string> => {
    const keys = new Set<string>([key]);
    for (const ch of children.get(key) ?? []) for (const k of below(ch.key)) keys.add(k);
    return keys;
  };
  const total = s.db.prepare(`SELECT COUNT(DISTINCT i.key) FROM items i, json_each(i.data, '$.collections') WHERE i.trashed = 0 AND value IN (SELECT value FROM json_each(?))`).pluck();
  const rows: string[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const k of (children.get(parent) ?? []).sort((a, b) => a.name.localeCompare(b.name))) {
      const n = counts.get(k.key);
      const sub = children.get(k.key)?.length ? (total.get(JSON.stringify([...below(k.key)])) as number) : null;
      rows.push(`<tr><td style="padding-left:${10 + depth * 22}px"><a href="${papersHref({ collection: k.key })}">${esc(k.name)}</a></td>
<td class="num">${num(n?.papers ?? 0)}</td><td class="num">${num(n?.with_pdf ?? 0)}</td><td class="num">${sub === null ? "" : num(sub)}</td></tr>`);
      walk(k.key, depth + 1);
    }
  };
  walk(null, 0);
  const none = s.db.prepare("SELECT COUNT(*) FROM items i WHERE i.trashed = 0 AND COALESCE(json_array_length(i.data, '$.collections'), 0) = 0").pluck().get() as number;
  const body = `<h1>Collections</h1><p class="sub">Zotero's collections, as papers-mcp last synced them; papers only (books and web pages aren't counted). ${num(none)} papers are in no collection.</p>
${rows.length ? `<div class="scroll"><table><thead><tr><th>Collection</th><th class="num">Papers</th><th class="num">With a PDF</th><th class="num">With subcollections</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>`
    : '<p class="empty">No collections: the Zotero API in use doesn\'t serve them, or there are none.</p>'}`;
  return page(c, "Collections", "/admin/collections", body);
}

export function adminCitekeys(s: Stores, c: AdminContext, done: string | null = null): string {
  const missing = keylessPapers(s);
  const shared = s.db.prepare(`SELECT i.citekey, i.key, i.title, i.year FROM items i WHERE i.trashed = 0 AND i.citekey IN
    (SELECT citekey FROM items WHERE trashed = 0 AND citekey IS NOT NULL AND trim(citekey) != '' GROUP BY citekey HAVING COUNT(*) > 1)
    ORDER BY i.citekey, i.year`).all() as { citekey: string; key: string; title: string; year: number | null }[];
  const writes = Boolean(s.config.zoteroMcpUrl);
  const body = `<h1>Citekeys</h1><p class="sub">Citekeys come from Zotero (Better BibTeX). A paper added through the Web API (zotero-mcp, the intake page) gets none from Better BibTeX until a desktop Zotero assigns one, so papers-mcp proposes one by the rule corpus-mcp uses for books (author, year, first word of the title) and, when you press the button, writes it to Zotero's citation-key field, which Better BibTeX keeps. Fix other keys in Zotero; papers-mcp shows them as the next sync finds them.</p>${done ? `<p class="notice">${esc(done)}</p>` : ""}
<h2>Used by more than one paper <span class="count">${num(new Set(shared.map((r) => r.citekey.toLowerCase())).size)}</span></h2>
${shared.length ? `<table><thead><tr><th>Citekey</th><th>Paper</th><th>Year</th><th>Title</th></tr></thead><tbody>${shared.map((r) =>
    `<tr><td><code>${esc(r.citekey)}</code></td><td>${paperLink(r.key, null, r.title)}</td><td>${esc(r.year)}</td><td>${esc(r.title)}</td></tr>`).join("")}</tbody></table>` : '<p class="empty">None.</p>'}
<h2>Without a citekey <span class="count">${num(missing.length)}</span></h2>
${missing.length ? `<form method="post" action="/admin/citekeys">${writes ? "" : '<p class="note">Writing from this page is off (PAPERS_ZOTERO_MCP_URL).</p>'}
<table><thead><tr><th>Write</th><th>Citekey</th><th>Paper</th><th>Year</th><th>Title</th><th>Journal</th></tr></thead><tbody>${missing.map((r) =>
    `<tr><td><input type="checkbox" name="item" value="${esc(r.key)}"${r.proposed && !r.blockers.length ? " checked" : ""} aria-label="Write this key"></td>
<td><input type="text" name="key:${esc(r.key)}" value="${esc(r.proposed ?? "")}" size="24" aria-label="Citekey" spellcheck="false"${r.options.length > 1 ? ` list="ck-${esc(r.key)}"` : ""}>${r.options.length > 1
      ? `<datalist id="ck-${esc(r.key)}">${r.options.map((o) => `<option value="${esc(o)}">`).join("")}</datalist><div class="note">or by another author: ${r.options.slice(1).map((o) => `<code>${esc(o)}</code>`).join(" ")}</div>` : ""}${r.blockers.length
      ? `<div class="bad-text">${esc(r.blockers.join(", "))}: fix the record in Zotero, or tick it to write this key anyway.</div>` : ""}</td>
<td>${paperLink(r.key, null, r.title)}</td><td>${esc(r.year)}</td><td>${esc(r.title)}</td><td>${esc(r.venue ?? "")}</td></tr>`).join("")}</tbody></table>
${writes ? '<p><button>Write the ticked citekeys to Zotero</button> <span class="note">through zotero-mcp; edit a key first, or pick another author&rsquo;s from its list. A key already taken is left out.</span></p>' : ""}</form>` : '<p class="empty">None.</p>'}
${offRuleSection(s, writes)}`;
  return page(c, "Citekeys", "/admin/citekeys", body);
}

/**
 * Papers whose key isn't the rule's, often a key from before Better BibTeX that manuscripts cite. Nothing is ticked:
 * replacing one is a choice. The old key is kept as an alias, so manuscripts keep building until they're updated.
 */
function offRuleSection(s: Stores, writes: boolean): string {
  const rows = offRulePapers(s);
  const head = `<h2>Keys that don't follow the rule <span class="count">${num(rows.length)}</span></h2>`;
  if (!rows.length) return `${head}<p class="empty">None.</p>`;
  return `${head}<details class="group"><summary><strong>Show them</strong> <span class="note">Replacing a key keeps the old one as an alias in the item&rsquo;s Extra (<code>tex.ids</code>), which Better BibTeX exports as BibLaTeX <code>ids</code>: a manuscript citing the old key still builds from a references.bib exported from desktop Zotero, and holdings-mcp resolves it too, until the manuscript is updated.</span></summary>
<form method="post" action="/admin/citekeys"><input type="hidden" name="do" value="replace">
<table><thead><tr><th>Replace</th><th>Now</th><th>With</th><th>Paper</th><th>Year</th><th>Title</th></tr></thead><tbody>${rows.map((r) =>
    `<tr><td><input type="checkbox" name="item" value="${esc(r.key)}" aria-label="Replace this key"><input type="hidden" name="was:${esc(r.key)}" value="${esc(r.citekey)}"></td>
<td><code>${esc(r.citekey)}</code>${r.aliases.length ? `<div class="note">aliases: ${r.aliases.map((a) => `<code>${esc(a)}</code>`).join(" ")}</div>` : ""}</td>
<td><input type="text" name="key:${esc(r.key)}" value="${esc(r.options[0])}" size="24" aria-label="New citekey" spellcheck="false"${r.options.length > 1 ? ` list="rk-${esc(r.key)}"` : ""}>${r.options.length > 1
      ? `<datalist id="rk-${esc(r.key)}">${r.options.map((o) => `<option value="${esc(o)}">`).join("")}</datalist><div class="note">or by another author: ${r.options.slice(1).map((o) => `<code>${esc(o)}</code>`).join(" ")}</div>` : ""}</td>
<td>${paperLink(r.key, r.citekey, r.title)}</td><td>${esc(r.year)}</td><td>${esc(r.title)}</td></tr>`).join("")}</tbody></table>
${writes ? '<p><button>Replace the ticked keys in Zotero</button> <span class="note">through zotero-mcp: the old key into the aliases first, then the new key.</span></p>' : ""}</form></details>`;
}

/** A folded group of rows with its count, open when it has any. */
const fold = (title: string, intro: string, head: string[], rows: string[]) =>
  `<details class="group"${rows.length ? " open" : ""}><summary><strong>${esc(title)}</strong> <span class="count">${num(rows.length)}</span> <span class="note">${intro}</span></summary>
${rows.length ? `<div class="scroll"><table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>` : '<p class="empty">None.</p>'}</details>`;

const normTitle = (t: string) => t.toLowerCase().replace(/<[^>]+>/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function adminHealth(s: Stores, c: AdminContext): string {
  type Paper = { key: string; citekey: string | null; title: string; year: number | null; venue: string | null; item_type: string; doi: string | null; creators: string };
  const papers = s.db.prepare("SELECT key, citekey, title, year, venue, item_type, doi, creators FROM items WHERE trashed = 0").all() as Paper[];
  const row = (p: Paper, extra = "") => `<tr><td>${paperLink(p.key, p.citekey, p.title)}</td><td>${esc(p.year)}</td><td>${esc(p.title)}</td><td>${esc(p.venue ?? "")}</td>${extra}</tr>`;

  const files = s.db.prepare(`SELECT i.key, i.citekey, i.title, f.attachment_key, f.status, f.error, f.label_source FROM files f JOIN attachments a ON a.key = f.attachment_key
    JOIN items i ON i.key = a.parent_key WHERE a.trashed = 0 AND i.trashed = 0`).all() as { key: string; citekey: string | null; title: string; attachment_key: string; status: string; error: string | null; label_source: string | null }[];
  const broken = files.filter((f) => f.status !== "indexed").map((f) => `<tr><td>${paperLink(f.key, f.citekey, f.title)}</td><td>${esc(f.title)}</td><td>${badge(f.status)}</td>
<td class="note">${esc(f.error ?? (f.status === "no_text" ? "a scan with no text layer" : f.status === "missing" ? "not on the WebDAV server" : ""))}</td></tr>`);
  const fileLabels = files.filter((f) => f.status === "indexed" && f.label_source === "file").map((f) => `<tr><td>${paperLink(f.key, f.citekey, f.title)}</td><td>${esc(f.title)}</td>
<td><a href="/admin/papers/${esc(encodeURIComponent(f.attachment_key))}/read">Read</a></td></tr>`);

  const journalTypes = new Set(["journalArticle", "conferencePaper", "bookSection"]);
  const noYear = papers.filter((p) => p.year === null).map((p) => row(p));
  const noJournal = papers.filter((p) => journalTypes.has(p.item_type) && !p.venue?.trim()).map((p) => row(p, `<td class="note">${esc(p.item_type)}</td>`));
  const noAuthors = papers.filter((p) => { try { return (JSON.parse(p.creators) as unknown[]).length === 0; } catch { return true; } }).map((p) => row(p));
  const noDoi = papers.filter((p) => p.item_type === "journalArticle" && !p.doi).map((p) => row(p));

  const dupes = (keyOf: (p: Paper) => string | null) => {
    const groups = new Map<string, Paper[]>();
    for (const p of papers) { const k = keyOf(p); if (k) groups.set(k, [...(groups.get(k) ?? []), p]); }
    return [...groups.values()].filter((g) => g.length > 1);
  };
  const dupRows = (groups: Paper[][]) => groups.flatMap((g, n) => g.map((p, i) => row(p, i === 0 ? `<td rowspan="${g.length}" class="note">group ${n + 1}</td>` : "")));
  const sameDoi = dupes((p) => p.doi?.toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, "") ?? null);
  const sameTitle = dupes((p) => { const t = normTitle(p.title); return t.length > 12 ? t : null; });
  const sameFile = s.db.prepare(`SELECT f.sha256, i.key, i.citekey, i.title, f.attachment_key, a.filename FROM files f JOIN attachments a ON a.key = f.attachment_key JOIN items i ON i.key = a.parent_key
    WHERE f.sha256 IS NOT NULL AND a.trashed = 0 AND i.trashed = 0 AND f.sha256 IN (SELECT f2.sha256 FROM files f2 JOIN attachments a2 ON a2.key = f2.attachment_key
    WHERE a2.trashed = 0 AND f2.sha256 IS NOT NULL GROUP BY f2.sha256 HAVING COUNT(*) > 1) ORDER BY f.sha256`).all() as { sha256: string; key: string; citekey: string | null; title: string; attachment_key: string; filename: string | null }[];

  const total = broken.length + fileLabels.length + noYear.length + noJournal.length + noAuthors.length + sameDoi.length + sameTitle.length + sameFile.length;
  const body = `<h1>Library health</h1><p class="sub">${num(total)} things to look at across ${num(papers.length)} papers. Metadata is fixed in Zotero; papers-mcp shows the fix after the next sync.</p>
<h2>PDFs</h2>
${fold("Not indexed", "Failed, a scan with no text, or not on the WebDAV server.", ["Paper", "Title", "State", "Why"], broken)}
${fold("Page labels are file positions", "No printed numbering found: citations would use file positions. Pin the labels from the paper's page.", ["Paper", "Title", ""], fileLabels)}
<h2>Metadata</h2>
${fold("No year", "", ["Paper", "Year", "Title", "Journal"], noYear)}
${fold("No journal", "Articles, conference papers and chapters with no journal, proceedings or book title.", ["Paper", "Year", "Title", "Journal", "Type"], noJournal)}
${fold("No authors", "", ["Paper", "Year", "Title", "Journal"], noAuthors)}
${fold("Articles without a DOI", "Some never had one; the rest can be looked up.", ["Paper", "Year", "Title", "Journal"], noDoi)}
<h2>Duplicates</h2>
${fold("Same DOI", "Two Zotero items for one paper: merge them in Zotero.", ["Paper", "Year", "Title", "Journal", ""], dupRows(sameDoi))}
${fold("Same title", "Likely the same paper, or a preprint and its published version.", ["Paper", "Year", "Title", "Journal", ""], dupRows(sameTitle))}
${fold("Same PDF", "One file attached more than once.", ["Paper", "Title", "File"], sameFile.map((f) => `<tr><td>${paperLink(f.key, f.citekey, f.title)}</td><td>${esc(f.title)}</td><td>${esc(f.filename ?? "(no file name)")}</td></tr>`))}`;
  return page(c, "Library health", "/admin/health", body, { css: FOLD_CSS });
}

export const FOLD_CSS = `
details.group { margin: 10px 0 18px; }
details.group summary { cursor: pointer; padding: 4px 0; }`;
