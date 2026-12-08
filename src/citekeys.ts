import { type CslItem, type CslName, proposeCitekey } from "@jmajerus/citekey";
import type { Metadata } from "./lookup.js";
import { now } from "./db.js";
import { paperText } from "./web/layout.js";
import type { Stores } from "./papers.js";
import { ADDED_KEY, type Call, callEach } from "./zoteroMcp.js";

/**
 * Citekeys for papers filed through papers-mcp. Better BibTeX in desktop Zotero gives the library's keys, but an
 * item added through the Zotero Web API (zotero-mcp) has none until a person's Zotero assigns one, so papers-mcp
 * mints one by the rule corpus-mcp uses for books (@jmajerus/citekey, preset author-year-word: nye2011future) and
 * writes it to Zotero's own citation-key field with zotero_update_item, which Better BibTeX takes as pinned.
 * A key is kept unique among the papers here, and among keys already proposed for filings not yet in the index,
 * with an a–z suffix as Better BibTeX does.
 */

/** Words that make a name an organization's when the service doesn't say: "World Health Organization", "CERN Collaboration". */
const GROUP_WORDS = /\b(organi[sz]ation|association|society|institute|institution|consortium|collaboration|group|committee|council|commission|foundation|university|college|agency|department|ministry|cent(?:er|re)|network|team|board|federation|initiative|programme|program|alliance|investigators|office|bureau|panel|union|corporation|company)s?\b/i;

/**
 * A name as a lookup gives it: "Family, Given", or "Given Family" (PubMed: "Family GA"). Crossref gives a person as
 * "Family, Given" and an organization by its name alone, so a Crossref name without a comma is an organization.
 * PubMed says which names are groups (group); OpenAlex and arXiv don't, so a name with an organization's word in it
 * is taken as one. An organization is a literal, kept whole.
 */
export function cslName(name: string, source?: string, group = false): CslName {
  const n = name.trim();
  if (group || (!n.includes(",") && GROUP_WORDS.test(n))) return { literal: n };
  if (n.includes(",")) {
    const [family, ...rest] = n.split(",");
    return { family: family.trim(), given: rest.join(",").trim() };
  }
  const words = n.split(/\s+/);
  if (words.length === 1 || source === "Crossref") return { literal: n };
  if (source === "PubMed") return { family: words.slice(0, -1).join(" "), given: words[words.length - 1] };
  return { family: words[words.length - 1], given: words.slice(0, -1).join(" ") };
}

export function cslOf(m: { title: string; authors: string[]; groups?: string[]; year: number | null; venue?: string | null }, source?: string): CslItem {
  const groups = new Set(m.groups ?? []);
  return {
    title: m.title,
    ...(m.authors.length ? { author: m.authors.map((a) => cslName(a, source, groups.has(a))) } : {}),
    ...(m.year ? { issued: { "date-parts": [[m.year]] } } : {}),
  };
}

const RESERVATION_DAYS = 30;

/**
 * Keys in use or promised: every item's here, those reserved (minted for a filing, or written from the Citekeys tab)
 * and not yet in the index, and those in filings still to be sent. A reservation is let go once the index has the
 * key, or after 30 days unconfirmed (a filing given up).
 */
export function keysTaken(s: Stores): Set<string> {
  const taken = new Set((s.db.prepare("SELECT lower(citekey) FROM items WHERE citekey IS NOT NULL").pluck().all() as string[]));
  const cutoff = new Date(Date.now() - RESERVATION_DAYS * 86_400_000).toISOString();
  const drop = s.data.prepare("DELETE FROM citekey_reservations WHERE citekey = ?");
  for (const r of s.data.prepare("SELECT citekey, reserved_at FROM citekey_reservations").all() as { citekey: string; reserved_at: string }[]) {
    if (taken.has(r.citekey.toLowerCase()) || r.reserved_at < cutoff) drop.run(r.citekey);
    else taken.add(r.citekey.toLowerCase());
  }
  for (const detail of s.data.prepare("SELECT detail FROM intake WHERE status IN ('prepared', 'sending', 'stalled') AND detail LIKE '%citation_key%'").pluck().all() as string[]) {
    for (const m of detail.matchAll(/"citation_key":"([^"]+)"/g)) taken.add(m[1].toLowerCase());
  }
  return taken;
}

/** Holds a key until the index has it. False when it is held already (for another item). */
export function reserveCitekey(s: Stores, key: string, itemKey: string | null = null): boolean {
  const held = s.data.prepare("SELECT item_key FROM citekey_reservations WHERE citekey = ?").get(key) as { item_key: string | null } | undefined;
  if (held) return itemKey !== null && held.item_key === itemKey;
  s.data.prepare("INSERT INTO citekey_reservations (citekey, item_key, reserved_at) VALUES (?, ?, ?)").run(key, itemKey, now());
  return true;
}

export function releaseCitekey(s: Stores, key: string): void {
  s.data.prepare("DELETE FROM citekey_reservations WHERE citekey = ?").run(key);
}

/** A unique key for this item, or null when the rule finds nothing to build one from. Reserves nothing. */
export function mintCitekey(s: Stores, csl: CslItem, taken: Set<string> = keysTaken(s)): string | null {
  const base = proposeCitekey(csl);
  if (!base) return null;
  if (!taken.has(base.toLowerCase())) return base;
  for (const suffix of "abcdefghijklmnopqrstuvwxyz") if (!taken.has(`${base}${suffix}`.toLowerCase())) return `${base}${suffix}`;
  return null;
}

/**
 * The call that writes a minted key. For a new item it waits for zotero_add_item's key, and is skipped when
 * zotero_add_item found the paper already in the library ("when": "added"), whose key stays as it is.
 */
export function citekeyCall(key: string, itemKey: string = ADDED_KEY): Call {
  return { tool: "zotero_update_item", arguments: { item_key: itemKey, fields: { citation_key: key } }, ...(itemKey === ADDED_KEY ? { when: "added" } : {}) };
}

/** A filing's key from its lookup, reserved, as a call: null when no key can be made. */
export function citekeyFor(s: Stores, m: Metadata, itemKey?: string): { key: string; call: Call } | null {
  const csl = cslOf(m, m.source);
  if (blockersOf(csl).length) return null;
  const key = mintCitekey(s, csl);
  if (!key) return null;
  reserveCitekey(s, key, itemKey ?? null);
  return { key, call: citekeyCall(key, itemKey) };
}

/**
 * What keeps the rule from a key worth writing unasked (corpus-mcp's blockers): no author, editor, or organization,
 * or no year. Filing mints none then; the Citekeys tab lists the paper with the reason, unticked.
 */
export function blockersOf(csl: CslItem): string[] {
  const blockers: string[] = [];
  if (!csl.author?.length) blockers.push("no author");
  if (!csl.issued) blockers.push("no year");
  return blockers;
}

/**
 * A key for each of the first ten authors in turn, first author first: the first author isn't always the one a
 * paper is known by. Each is unique against taken; only the first is the proposal.
 */
export function keyOptions(s: Stores, csl: CslItem, taken: Set<string>): string[] {
  const authors = (csl.author ?? []).slice(0, 10);
  const out: string[] = [];
  for (let i = 0; i < Math.max(1, authors.length); i++) {
    const key = mintCitekey(s, i ? { ...csl, author: [authors[i], ...authors.filter((_, j) => j !== i)] } : csl, taken);
    if (key && !out.includes(key)) out.push(key);
  }
  return out;
}

/**
 * A PDF's name in Zotero as people read it, exactly as Zotero 7's default "Rename File from Parent Metadata" names it
 * ({{ firstCreator suffix=" - " }}{{ year suffix=" - " }}{{ title truncate="100" }}, then Zotero.File.getValidFileName),
 * and as zotero-mcp names the free PDFs it finds: "Taylor - 2017 - What's Wrong With Negative Liberty.pdf" (two authors
 * "A and B", three or more "A et al."). The title is whole, subtitle kept, cut at 100 characters. Without a name, an
 * attachment downloaded from a URL is named after the URL's last part: a file's hash, or "file".
 */
export function pdfFileName(csl: CslItem): string {
  const names = (csl.author ?? []).map((n) => ("literal" in n && n.literal ? n.literal : (n as { family?: string }).family ?? "")).map((n) => n.trim()).filter(Boolean);
  const who = names.length > 2 ? `${names[0]} et al.` : names.join(" and ");
  const year = csl.issued?.["date-parts"]?.[0]?.[0];
  const title = String(csl.title ?? "").substring(0, 100).trim();
  // An empty part is left out with its " - " (with no title, Zotero's template would leave one dangling).
  return `${validFileName([who, year ? String(year) : "", title].filter(Boolean).join(" - ").replace(/<[^>]+>/g, "")) || "Paper"}.pdf`;
}

/**
 * Zotero.File.getValidFileName, in its order: no space put in for what it deletes, and no other spacing changed (each
 * part was trimmed before; a space left before a deleted last character stays, as in Zotero).
 */
function validFileName(name: string): string {
  return name
    .replace(/[/\\?*:|"<>]/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u2000-\u200A]/g, " ")
    .replace(/[\u200B-\u200E]/g, "")
    .replace(/[\u2028\u2029]/g, " ")
    // eslint-disable-next-line no-control-regex
    // Zotero's class has no u flag, so it deletes every surrogate: any character beyond U+FFFF (an emoji, 𝜋) goes.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/g, "")
    .normalize("NFC")
    .replace(/[\u2068\u2069]/g, "")
    .replace(/^\./, "");
}

/** A citekey's shape: letters, digits, and the punctuation Better BibTeX keys use. */
export const CITEKEY_SHAPE = /^[A-Za-z0-9_][A-Za-z0-9_:.\-+]{0,79}$/;

type ZoteroCreator = { creatorType?: string; firstName?: string; lastName?: string; name?: string };

/**
 * An item here as the rule's input: its authors (else everyone named), year, and title. Names come from the item's
 * Zotero record, where an organization is a single-field name, so it keys by its acronym (who) as a literal.
 */
export function cslOfItem(s: Stores, item: { key: string; title: string; creators: string; year: number | null }): CslItem {
  let creators: ZoteroCreator[] = [];
  try {
    const data = s.db.prepare("SELECT data FROM items WHERE key = ?").pluck().get(item.key) as string | undefined;
    creators = (data ? (JSON.parse(data) as { creators?: ZoteroCreator[] }).creators : undefined) ?? [];
  } catch { /* the index's names below */ }
  if (!creators.length) {
    try {
      creators = (JSON.parse(item.creators) as { type?: string; name: string }[]).map((c) => ({ creatorType: c.type, ...(c.name.includes(",") ? { lastName: c.name.split(",")[0].trim(), firstName: c.name.split(",").slice(1).join(",").trim() } : { name: c.name }) }));
    } catch { /* none */ }
  }
  const authors = creators.filter((c) => c.creatorType === "author");
  const names: CslName[] = (authors.length ? authors : creators).map((c) => (c.name ? { literal: c.name } : { family: c.lastName ?? "", given: c.firstName ?? "" }));
  return {
    title: item.title,
    ...(names.length ? { author: names } : {}),
    ...(item.year ? { issued: { "date-parts": [[item.year]] } } : {}),
  };
}

/** The call that gives an item here a key, reserved, when it has none: null when it has one, or none can be made. */
export function citekeyForItem(s: Stores, item: { key: string; title: string; creators: string; year: number | null; citekey: string | null }): { key: string; call: Call } | null {
  if (item.citekey) return null;
  const csl = cslOfItem(s, item);
  if (blockersOf(csl).length) return null;
  const key = mintCitekey(s, csl);
  if (!key) return null;
  reserveCitekey(s, key, item.key);
  return { key, call: citekeyCall(key, item.key) };
}

/** A key reserved for this very item (a press that was cut off, pressed again). */
const reservedFor = (s: Stores, key: string, itemKey: string) =>
  (s.data.prepare("SELECT item_key FROM citekey_reservations WHERE citekey = ?").pluck().get(key) as string | null | undefined) === itemKey;

interface Keyless { key: string; title: string; year: number | null; venue: string | null; creators: string }

/**
 * The papers here without a citekey, each with a key proposed for it (unique among the list as well), the keys its
 * other authors would give, and what stands in the way of a key (no author, no year).
 */
export function keylessPapers(s: Stores): (Keyless & { proposed: string | null; options: string[]; blockers: string[] })[] {
  const rows = s.db.prepare(`SELECT key, title, year, venue, creators FROM items WHERE trashed = 0 AND (citekey IS NULL OR trim(citekey) = '')
    ORDER BY title COLLATE NOCASE`).all() as Keyless[];
  // One set for the whole list, each proposal added as it is made: proposals are unique within the list too.
  const taken = keysTaken(s);
  return rows.map((r) => {
    const csl = cslOfItem(s, r);
    const options = keyOptions(s, csl, taken);
    const proposed = options[0] ?? null;
    if (proposed) taken.add(proposed.toLowerCase());
    return { ...r, proposed, options, blockers: blockersOf(csl) };
  });
}

/**
 * The aliases an item's Extra gives: every `tex.ids: a, b` line (Better BibTeX copies tex.* lines into its export, so
 * they come out as `ids`), and the raw `tex.ids= a` form. All lines are read, since zotero_batch_update's set_keys
 * keeps only the first "tex.ids:" line and the merged value must hold the others' aliases.
 */
export function aliasesOf(extra: string | undefined | null): string[] {
  const out: string[] = [];
  for (const m of (extra ?? "").matchAll(/^\s*tex\.ids\s*[:=]\s*(.*)$/gim)) {
    for (const k of m[1].split(/[,\s]+/).map((a) => a.trim().replace(/^@/, "")).filter(Boolean)) if (!out.some((o) => o.toLowerCase() === k.toLowerCase())) out.push(k);
  }
  return out;
}

/** A raw `tex.ids=` line, which set_keys can't edit (it isn't a "Key:" line) and a second line would duplicate. */
const rawAliasLine = (extra: string | undefined | null) => /^\s*tex\.ids\s*=/im.test(extra ?? "");

/**
 * The calls that replace an item's citekey and keep the old one working: first the old key joins the aliases in
 * Extra (`tex.ids`, kept as they are otherwise), so a references.bib exported from Zotero still has it for
 * manuscripts that cite it, then the new key. A "Citation Key:" line in Extra, if the item has one, gets the new key
 * too, so the two never disagree. If the first call fails the key isn't changed.
 */
export function replaceCalls(itemKey: string, from: string, to: string, extra: string | null | undefined): Call[] {
  const aliases = aliasesOf(extra).filter((k) => k.toLowerCase() !== to.toLowerCase());
  if (!aliases.some((k) => k.toLowerCase() === from.toLowerCase())) aliases.push(from);
  const extraLine = /^\s*Citation Key\s*:/im.test(extra ?? "");
  return [
    { tool: "zotero_batch_update", arguments: { item_keys: [itemKey], set_keys: { "tex.ids": aliases.join(", "), ...(extraLine ? { "Citation Key": to } : {}) } } },
    citekeyCall(to, itemKey),
  ];
}

/** The keys the rule gives this item, one per author (before any a–z suffix). */
function ruleKeys(csl: CslItem): string[] {
  const authors = (csl.author ?? []).slice(0, 10);
  const keys = new Set<string>();
  for (let i = 0; i < Math.max(1, authors.length); i++) {
    const key = proposeCitekey(i ? { ...csl, author: [authors[i], ...authors.filter((_, j) => j !== i)] } : csl);
    if (key) keys.add(key.toLowerCase());
  }
  return [...keys];
}

/** Whether a key is the rule's for this item, by any of its authors, with or without an a–z suffix. */
export function followsRule(key: string, csl: CslItem): boolean {
  const k = key.toLowerCase();
  return ruleKeys(csl).some((base) => k === base || (k.length === base.length + 1 && k.startsWith(base) && /[a-z]$/.test(k)));
}

interface Keyed { key: string; citekey: string; title: string; year: number | null; venue: string | null; creators: string; data: string }

/**
 * The papers whose key isn't the rule's (often keys from before Better BibTeX), each with the rule's keys to replace
 * it with and the aliases it has already. Papers the rule can't key (no author, no year) aren't listed.
 */
export function offRulePapers(s: Stores): { key: string; citekey: string; title: string; year: number | null; venue: string | null; options: string[]; aliases: string[] }[] {
  const rows = s.db.prepare(`SELECT key, citekey, title, year, venue, creators, data FROM items WHERE trashed = 0 AND citekey IS NOT NULL AND trim(citekey) != ''
    ORDER BY citekey COLLATE NOCASE`).all() as Keyed[];
  const taken = keysTaken(s);
  const out = [];
  for (const r of rows) {
    const csl = cslOfItem(s, r);
    if (blockersOf(csl).length || followsRule(r.citekey, csl)) continue;
    const options = keyOptions(s, csl, taken);
    if (!options.length) continue;
    taken.add(options[0].toLowerCase());
    let extra: string | undefined;
    try { extra = (JSON.parse(r.data) as { extra?: string }).extra; } catch { /* none */ }
    out.push({ key: r.key, citekey: r.citekey, title: r.title, year: r.year, venue: r.venue, options, aliases: aliasesOf(extra) });
  }
  return out;
}

/**
 * The Citekeys tab's two buttons. "write" (the default): the ticked keyless papers' keys, as the person left them in
 * the form. "replace": the ticked papers' keys replaced with the rule's, each old key kept as an alias. Checked, then
 * written through zotero-mcp; pressing the button is the owner's approval. A paper whose key isn't as the list showed
 * it any more, or a key that is malformed or taken (here, or twice in the form), is left out and named in the message.
 */
export async function citekeyAction(s: Stores, fields: URLSearchParams): Promise<{ message: string; sync: boolean }> {
  const replace = fields.get("do") === "replace";
  const picked = [...new Set(fields.getAll("item"))];
  if (!picked.length) return { message: replace ? "Tick the papers whose keys to replace." : "Tick the papers whose keys to write.", sync: false };
  const item = s.db.prepare("SELECT key, citekey, title, data FROM items WHERE key = ? AND trashed = 0");
  const taken = keysTaken(s);
  const problems: string[] = [];
  const groups: Call[][] = [];
  const names = new Map<string, string>();
  for (const key of picked) {
    const want = (fields.get(`key:${key}`) ?? "").trim();
    const row = item.get(key) as { key: string; citekey: string | null; title: string; data: string } | undefined;
    // Named for a person: its short title, with the Zotero key in brackets (it has the old key or none).
    const who = row ? paperText({ key, citekey: null, title: row.title }) : key;
    const has = row?.citekey?.trim() || null;
    const was = (fields.get(`was:${key}`) ?? "").trim();
    if (!row) problems.push(`${key}: not in the library`);
    else if (!replace && has) problems.push(`${who}: has ${has} already`);
    else if (replace && (!has || has !== was)) problems.push(`${who}: its key is ${has ?? "gone"} now, not ${was}; reload the page`);
    else if (!CITEKEY_SHAPE.test(want)) problems.push(`${who}: "${want}" isn't a citekey (letters, digits and _ : . - +)`);
    else if (has && has.toLowerCase() === want.toLowerCase()) problems.push(`${who}: has ${want} already`);
    else if (taken.has(want.toLowerCase()) && !reservedFor(s, want, key)) problems.push(`${who}: ${want} is taken`);
    else {
      // Held before any call is made (all in this synchronous pass), so a filing or another press can't take it meanwhile.
      taken.add(want.toLowerCase());
      reserveCitekey(s, want, key);
      let extra: string | undefined;
      try { extra = (JSON.parse(row.data) as { extra?: string }).extra; } catch { /* none */ }
      if (has && rawAliasLine(extra)) {
        releaseCitekey(s, want);
        problems.push(`${who}: its Extra has a "tex.ids=" line, which can't be merged safely; change its key in Zotero, adding ${has} to that line`);
        continue;
      }
      groups.push(has ? replaceCalls(key, has, want, extra) : [citekeyCall(want, key)]);
      names.set(key, who);
    }
  }
  const done = groups.length ? await callEach(s, groups) : [];
  const ok = done.filter((d) => d.ok);
  done.forEach((d, i) => {
    if (d.ok) return;
    const group = groups[i];
    const wanted = (group[group.length - 1].arguments.fields as { citation_key: string }).citation_key;
    // Refused: the key wasn't written, so it's free again. Cut off: it may be written, so held until the index says or it lapses.
    if (d.refused) releaseCitekey(s, wanted);
    const itemKey = String(group[0].arguments.item_key ?? (group[0].arguments.item_keys as string[])[0]);
    problems.push(`${names.get(itemKey) ?? itemKey}: ${d.error}${d.made ? " (its old key was added to its aliases; the key itself wasn't changed)" : ""}`);
  });
  const n = ok.length;
  const message = [
    n ? (replace ? `Replaced ${n} citekey${n === 1 ? "" : "s"} in Zotero, each old key kept as an alias (tex.ids), so manuscripts that cite it still build from an exported references.bib;`
      : `Wrote ${n} citekey${n === 1 ? "" : "s"} to Zotero;`) + " they show here after the sync that has started."
      : replace ? "No citekey replaced." : "No citekey written.",
    problems.length ? `Left out: ${problems.join("; ")}.` : "",
  ].filter(Boolean).join(" ");
  return { message, sync: n > 0 };
}
