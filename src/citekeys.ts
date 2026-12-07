import { type CslItem, type CslName, proposeCitekey } from "@jmajerus/citekey";
import type { Metadata } from "./lookup.js";
import { now } from "./db.js";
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

/**
 * A name as a lookup gives it: "Family, Given", or "Given Family" (PubMed: "Family GA"). Crossref gives a person as
 * "Family, Given" and an organization by its name alone, so a Crossref name without a comma is an organization.
 */
export function cslName(name: string, source?: string): CslName {
  const n = name.trim();
  if (n.includes(",")) {
    const [family, ...rest] = n.split(",");
    return { family: family.trim(), given: rest.join(",").trim() };
  }
  const words = n.split(/\s+/);
  if (words.length === 1 || source === "Crossref") return { literal: n };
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
    else if (taken.has(want.toLowerCase()) && !reservedFor(s, want, key)) problems.push(`${key}: ${want} is taken`);
    else {
      // Held before any call is made (all in this synchronous pass), so a filing or another press can't take it meanwhile.
      taken.add(want.toLowerCase());
      reserveCitekey(s, want, key);
      calls.push(citekeyCall(want, key));
    }
  }
  const done = calls.length ? await callEach(s, calls) : [];
  const ok = done.filter((d) => d.ok);
  for (const d of done.filter((d) => !d.ok)) {
    // Refused: not written, so free again. Cut off: it may be written, so held until the index says or it lapses.
    if (d.refused) releaseCitekey(s, (d.call.arguments.fields as { citation_key: string }).citation_key);
    problems.push(`${d.call.arguments.item_key}: ${d.error}`);
  }
  const message = [
    ok.length ? `Wrote ${ok.length} citekey${ok.length === 1 ? "" : "s"} to Zotero; they show here after the sync that has started.` : "No citekey written.",
    problems.length ? `Left out: ${problems.join("; ")}.` : "",
  ].filter(Boolean).join(" ");
  return { message, sync: ok.length > 0 };
}
