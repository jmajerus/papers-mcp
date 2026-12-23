import type { PublicSite, QuotePublic, ReaderAdjustRequest, ReaderQuote } from "@jmajerus/reader";
import { itemsFeed } from "./anchors.js";
import { getMeta, setMeta } from "./db.js";
import type { Stores } from "./papers.js";

/**
 * quote-mcp, where quotes are kept (PLAN.md stage 5). The Reader shows a paper's quotes from it and saves new
 * ones to it, through its LAN-only /api/papers/quotes. A browser that came through the tunnel can't reach those
 * routes, so this server calls them for the page, as corpus-mcp does for books.
 */

interface QuoteMcpQuote { id: number; comment: string | null; tags: string[]; flags: string[]; admin_path: string; public?: QuotePublic; not_adjustable?: string | null }

interface LocalAnchor { quote_id: number; attachment_key: string; start_page: number; start_offset: number; end_page: number; end_offset: number }

export class QuoteMcpError extends Error {}

async function call(base: string, method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 15_000): Promise<{ status: number; body: Record<string, unknown> }> {
  let res: Response;
  try {
    res = await fetch(base + path, {
      method, signal: AbortSignal.timeout(timeoutMs),
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
  } catch (error) {
    throw new QuoteMcpError(`quote-mcp can't be reached (${(error as Error).message}).`);
  }
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

/**
 * Tells quote-mcp when the papers with text here have changed (GET /api/papers/items), by asking it to refresh:
 * add_quote then checks a paper's quotes against its PDF from now, rather than from quote-mcp's next import (every 30
 * minutes). Run after each index, since a paper can be filed through zotero-mcp without this server being asked. The
 * list it was last told of is kept (quotes_told), so a failure is only logged and the next refresh asks again.
 */
export function tellQuotes(s: Stores): void {
  const base = s.config.quoteMcpUrl;
  if (!base) return;
  const { etag } = itemsFeed(s);
  if (getMeta(s.db, "quotes_told") === etag) return;
  const later = "the next refresh asks again";
  void call(base, "POST", "/api/refresh", undefined, 90_000).then(({ status, body }) => {
    if (status !== 200) console.error(`quote-mcp answered ${status} when told the papers changed; ${later}.`);
    // It answers 200 with what it couldn't refresh in errors, empty when it did it all. Without that list, it didn't say it refreshed.
    else if (!Array.isArray(body.errors)) console.error(`quote-mcp answered 200 without saying what it refreshed when told the papers changed; ${later}.`);
    else if (body.errors.length) console.error(`quote-mcp couldn't refresh everything when told the papers changed (${body.errors.join("; ")}); ${later}.`);
    else setMeta(s.db, "quotes_told", etag);
  }).catch((error: Error) => console.error(`${error.message} It wasn't told the papers changed; ${later}.`));
}

const work = (s: Stores, itemKey: string) => `zotero:${s.config.zotero.library}/${itemKey}`;

/** Every quote quote-mcp has checked against the paper, and how much its public site shows. */
async function paperQuotes(s: Stores, base: string, itemKey: string): Promise<{ all: QuoteMcpQuote[]; site: unknown }> {
  const r = await call(base, "GET", `/api/papers/quotes?item=${encodeURIComponent(work(s, itemKey))}`);
  if (r.status !== 200 || !Array.isArray(r.body.quotes)) throw new QuoteMcpError(`quote-mcp answered ${r.status} for this paper's quotes.`);
  return { all: r.body.quotes as QuoteMcpQuote[], site: r.body.public_site };
}

/**
 * The paper's quotes on stored pages from–to (0-based) of one PDF. Where each is comes from the anchors kept
 * here, which follow every re-index and pin; quote-mcp only says which quotes there are, and their notes and
 * tags. A quote whose anchor is orphaned, or on another of the paper's PDFs, isn't highlighted. tags are those
 * on all the paper's quotes, for the save bar's suggestions.
 */
export async function readerQuotes(s: Stores, base: string, itemKey: string, attachment: string, from: number, to: number): Promise<{ quotes: ReaderQuote[]; tags: string[]; site?: PublicSite }> {
  const { all, site } = await paperQuotes(s, base, itemKey);
  const anchor = s.data.prepare("SELECT * FROM anchors WHERE quote_id = ? AND status = 'verified'");
  const quotes: ReaderQuote[] = [];
  for (const q of all) {
    const a = anchor.get(q.id) as LocalAnchor | undefined;
    if (!a || a.attachment_key !== attachment || a.start_page > to || a.end_page < from || q.flags.includes("anchor_lost")) continue;
    quotes.push({
      id: q.id, start_page: a.start_page + 1, start_offset: a.start_offset, end_page: a.end_page + 1, end_offset: a.end_offset,
      comment: q.comment, tags: q.tags, flags: q.flags, ...(q.public ? { public: q.public } : {}), ...(q.not_adjustable ? { not_adjustable: q.not_adjustable } : {}),
    });
  }
  return {
    quotes, tags: [...new Set(all.flatMap((q) => q.tags))].sort((a, b) => a.localeCompare(b)),
    ...(site === "quotes" || site === "catalogue" || site === "none" ? { site } : {}),
  };
}

export interface ReaderSave { text: string; page?: number; comment?: string; tags?: string[]; request_id?: string }

/**
 * Saves the Reader's selection with quote-mcp's add_quote, recorded as the person saving it. The answer is what
 * the page shows: saved (or already saved) with the quote, or not saved with a reason and the closest passages.
 */
export async function saveReaderQuote(s: Stores, base: string, itemKey: string, save: ReaderSave, by: string) {
  const { page, ...rest } = save;
  return readerAnswer(await call(base, "POST", "/api/papers/quotes", { work: work(s, itemKey), ...rest, ...(page ? { file_page: page } : {}), by }));
}

/**
 * Moves the ends of one of the paper's quotes to where the Reader's handles were dragged, as the person moving
 * them. quote-mcp goes by the quote's number alone, so another work's quote is refused here: null.
 */
export async function adjustReaderQuote(s: Stores, base: string, itemKey: string, quote: number, adjust: ReaderAdjustRequest, by: string) {
  const { all } = await paperQuotes(s, base, itemKey);
  if (!all.some((q) => q.id === quote)) return null;
  return readerAnswer(await call(base, "POST", `/api/papers/quotes/${quote}/adjust`, { ...adjust, by }));
}

/** quote-mcp's answer to a save or an adjustment, as the page shows it. */
function readerAnswer(r: { status: number; body: Record<string, unknown> }) {
  const b = r.body;
  if (r.status === 200 && b.saved === true) return { saved: true, quote: b.quote, warnings: (b.warnings as string[] | undefined) ?? [] };
  if (r.status === 201) return { saved: true, quote: b.quote, warnings: (b.warnings as string[] | undefined) ?? [] };
  if (r.status === 200) return { saved: false, already: true, reason: (b.reason as string | undefined) ?? "Already saved.", quote: b.quote };
  if (r.status === 422) {
    // quote-mcp's closest passages name file_page; the Reader jumps to `page`.
    const closest = ((b.closest as { file_page?: number; page?: number }[] | undefined) ?? []).map((c) => ({ ...c, page: c.page ?? c.file_page }));
    return { saved: false, reason: (b.message as string | undefined) ?? "Not found in the paper.", closest };
  }
  if (r.status === 502 || r.status === 503) throw new QuoteMcpError("quote-mcp couldn't check the passage against this paper.");
  throw new QuoteMcpError(`quote-mcp answered ${r.status}${typeof b.error === "string" ? ` (${b.error})` : ""}.`);
}

/** What quote-mcp's public site shows: its level ("quotes" shows their words), when it was last built, and each quote's decision. */
export interface PublicFlags { site: PublicSite; builtAt: string | null; quotes: Map<number, QuotePublic> }

/** quote-mcp takes at most 50,000 ids (and 1 MB) a request; papers-mcp asks for 10,000 at a time. */
const PUBLIC_BATCH = 10_000;

/**
 * quote-mcp's public decision for these quotes (POST /api/papers/public), asked on every read so it is never a stale copy.
 * Asked in batches, together within 2 seconds. Null when quote-mcp can't say for all of them: not set up, unreachable,
 * without that route yet, or refusing a batch. A page then shows the quotes without it rather than wait.
 */
export async function publicFlags(base: string, ids: number[]): Promise<PublicFlags | null> {
  const signal = AbortSignal.timeout(2_000);
  const batches: number[][] = [];
  for (let i = 0; i < ids.length; i += PUBLIC_BATCH) batches.push(ids.slice(i, i + PUBLIC_BATCH));
  const answers = await Promise.all((batches.length ? batches : [[]]).map((batch) => publicBatch(base, batch, signal)));
  if (answers.some((a) => !a)) return null;
  const [first, ...rest] = answers as PublicFlags[];
  for (const a of rest) for (const [id, q] of a.quotes) first.quotes.set(id, q);
  return first;
}

async function publicBatch(base: string, ids: number[], signal: AbortSignal): Promise<PublicFlags | null> {
  try {
    const res = await fetch(`${base}/api/papers/public`, {
      method: "POST", signal, headers: { "content-type": "application/json" }, body: JSON.stringify({ ids }),
    });
    if (res.status !== 200) {
      // Let the connection go: an unread body holds its socket until the stream is collected.
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const b = (await res.json()) as { site?: unknown; site_built_at?: unknown; quotes?: unknown };
    if ((b.site !== "quotes" && b.site !== "catalogue" && b.site !== "none") || !Array.isArray(b.quotes)) return null;
    const quotes = new Map<number, QuotePublic>();
    for (const q of b.quotes as { quote_id?: unknown; shown?: unknown; held?: unknown; promoted?: unknown }[]) {
      if (Number.isSafeInteger(q.quote_id) && typeof q.shown === "boolean") {
        quotes.set(q.quote_id as number, {
          shown: q.shown, held: typeof q.held === "string" ? q.held : null, ...(q.promoted === true ? { promoted: true } : {}),
        });
      }
    }
    return { site: b.site, builtAt: typeof b.site_built_at === "string" ? b.site_built_at : null, quotes };
  } catch {
    return null;
  }
}
