import { type CslItem, type CslName, proposeCitekey } from "@jmajerus/citekey";
import type { Metadata } from "./lookup.js";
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

/** A name as a lookup or Zotero gives it: "Family, Given", or "Given Family" (PubMed: "Family GA"). */
export function cslName(name: string, source?: string): CslName {
  const n = name.trim();
  if (n.includes(",")) {
    const [family, ...rest] = n.split(",");
    return { family: family.trim(), given: rest.join(",").trim() };
  }
  const words = n.split(/\s+/);
  if (words.length === 1) return { literal: n };
  if (source === "PubMed") return { family: words.slice(0, -1).join(" "), given: words[words.length - 1] };
  return { family: words[words.length - 1], given: words.slice(0, -1).join(" ") };
}

export function cslOf(m: { title: string; authors: string[]; year: number | null; venue?: string | null }, source?: string): CslItem {
  return {
    title: m.title,
    ...(m.authors.length ? { author: m.authors.map((a) => cslName(a, source)) } : {}),
    ...(m.year ? { issued: { "date-parts": [[m.year]] } } : {}),
  };
}

/** Keys in use or promised: every item's here, and those in filings prepared but not yet in the index. */
function keysTaken(s: Stores): Set<string> {
  const taken = new Set((s.db.prepare("SELECT lower(citekey) FROM items WHERE citekey IS NOT NULL").pluck().all() as string[]));
  for (const detail of s.data.prepare("SELECT detail FROM intake WHERE status IN ('prepared', 'sending', 'stalled', 'sent') AND detail LIKE '%citation_key%'").pluck().all() as string[]) {
    for (const m of detail.matchAll(/"citation_key":"([^"]+)"/g)) taken.add(m[1].toLowerCase());
  }
  return taken;
}

/** A unique key for this item, or null when the rule finds nothing to build one from. */
export function mintCitekey(s: Stores, csl: CslItem, also: Set<string> = new Set()): string | null {
  const base = proposeCitekey(csl);
  if (!base) return null;
  const taken = keysTaken(s);
  for (const k of also) taken.add(k.toLowerCase());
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

/** A filing's key from its lookup, as a call: null when no key can be made. */
export function citekeyFor(s: Stores, m: Metadata, itemKey?: string): { key: string; call: Call } | null {
  const key = mintCitekey(s, cslOf(m, m.source));
  return key ? { key, call: citekeyCall(key, itemKey) } : null;
}

/** A citekey's shape: letters, digits, and the punctuation Better BibTeX keys use. */
export const CITEKEY_SHAPE = /^[A-Za-z0-9_][A-Za-z0-9_:.\-+]{0,79}$/;

/** An item here as the rule's input: its authors (else everyone named), year, and title. */
export function cslOfItem(item: { title: string; creators: string; year: number | null }): CslItem {
  let creators: { type?: string; name: string }[] = [];
  try { creators = JSON.parse(item.creators); } catch { /* none */ }
  const authors = creators.filter((c) => c.type === "author");
  return cslOf({ title: item.title, authors: (authors.length ? authors : creators).map((c) => c.name), year: item.year });
}

/** The call that gives an item here a key, when it has none: null when it has one, or none can be made. */
export function citekeyForItem(s: Stores, item: { key: string; title: string; creators: string; year: number | null; citekey: string | null }): { key: string; call: Call } | null {
  if (item.citekey) return null;
  const key = mintCitekey(s, cslOfItem(item));
  return key ? { key, call: citekeyCall(key, item.key) } : null;
}

interface Keyless { key: string; title: string; year: number | null; venue: string | null; creators: string }

/** The papers here without a citekey, each with a key proposed for it (unique among the list as well). */
export function keylessPapers(s: Stores): (Keyless & { proposed: string | null })[] {
  const rows = s.db.prepare(`SELECT key, title, year, venue, creators FROM items WHERE trashed = 0 AND (citekey IS NULL OR trim(citekey) = '')
    ORDER BY title COLLATE NOCASE`).all() as Keyless[];
  const also = new Set<string>();
  return rows.map((r) => {
    const proposed = mintCitekey(s, cslOfItem(r), also);
    if (proposed) also.add(proposed);
    return { ...r, proposed };
  });
}

/**
 * The Citekeys tab's "Write to Zotero": the ticked papers' keys, as the person left them in the form, checked and
 * written through zotero-mcp. Pressing the button is the owner's approval. A paper that has a key by now, or a key
 * that is malformed or taken (here, or twice in the form), is left out and named in the message.
 */
export async function citekeyAction(s: Stores, fields: URLSearchParams): Promise<{ message: string; sync: boolean }> {
  const picked = [...new Set(fields.getAll("item"))];
  if (!picked.length) return { message: "Tick the papers whose keys to write.", sync: false };
  const item = s.db.prepare("SELECT key, citekey FROM items WHERE key = ? AND trashed = 0");
  const taken = keysTaken(s);
  const problems: string[] = [];
  const calls: Call[] = [];
  for (const key of picked) {
    const want = (fields.get(`key:${key}`) ?? "").trim();
    const row = item.get(key) as { key: string; citekey: string | null } | undefined;
    if (!row) problems.push(`${key}: not in the library`);
    else if (row.citekey?.trim()) problems.push(`${key}: has ${row.citekey} already`);
    else if (!CITEKEY_SHAPE.test(want)) problems.push(`${key}: "${want}" isn't a citekey (letters, digits and _ : . - +)`);
    else if (taken.has(want.toLowerCase())) problems.push(`${key}: ${want} is taken`);
    else {
      taken.add(want.toLowerCase());
      calls.push(citekeyCall(want, key));
    }
  }
  const done = calls.length ? await callEach(s, calls) : [];
  const ok = done.filter((d) => d.ok);
  for (const d of done.filter((d) => !d.ok)) problems.push(`${d.call.arguments.item_key}: ${d.error}`);
  const message = [
    ok.length ? `Wrote ${ok.length} citekey${ok.length === 1 ? "" : "s"} to Zotero; they show here after the sync that has started.` : "No citekey written.",
    problems.length ? `Left out: ${problems.join("; ")}.` : "",
  ].filter(Boolean).join(" ");
  return { message, sync: ok.length > 0 };
}
