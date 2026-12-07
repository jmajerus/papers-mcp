import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { now } from "./db.js";
import type { Stores } from "./papers.js";

/**
 * Filing from the intake page: papers-mcp makes a prepared filing's zotero-mcp calls itself, when the owner presses
 * "File in Zotero". zotero-mcp is still the only thing that writes to Zotero; the button is the owner's approval.
 *
 * A filing's calls are made in order. The key zotero_add_item returns goes where a later call has the placeholder.
 * After each call the rest are saved with that key filled in, so a filing that fails part way resumes where it
 * stopped instead of adding the paper again.
 */

export const ADDED_KEY = "<the key zotero_add_item returned>";

/** How long a claim lasts without a call made under it: past it, a server stopped mid-send, and the filing stalls. */
const SENDING_LAPSE = 15 * 60_000;

/**
 * A zotero-mcp call. when: "added" makes it only when zotero_add_item made a new item; when it found the paper
 * already in the library ("Already in library"), the call is left out (a citekey, which the item has already).
 */
export interface Call { tool: string; arguments: Record<string, unknown>; when?: "added" }

/** Something that makes one zotero-mcp tool call and returns its text, throwing when the tool reports an error. */
export interface ZoteroCaller { call(tool: string, args: Record<string, unknown>): Promise<string>; close(): Promise<void> }

export class ZoteroMcpError extends Error {}
/** zotero-mcp answered that it didn't make the call. */
export class ToolRefused extends ZoteroMcpError {}
/** A call that may or may not have been made. */
class CutOff extends ZoteroMcpError {}

async function connect(url: string): Promise<ZoteroCaller> {
  const client = new Client({ name: "papers-mcp", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  } catch (error) {
    throw new ZoteroMcpError(`zotero-mcp at ${url} can't be reached: ${(error as Error).message}`);
  }
  return {
    async call(tool, args) {
      const result = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 180_000 });
      const text = ((result.content ?? []) as { type: string; text?: string }[]).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
      // zotero-mcp's tools report failures as text starting with "Error".
      if (result.isError || /^\s*Error\b/.test(text)) throw new ToolRefused(text.trim().slice(0, 500) || `${tool} failed.`);
      return text;
    },
    close: () => client.close(),
  };
}

let connector: (url: string) => Promise<ZoteroCaller> = connect;
/** Tests replace the connection to zotero-mcp. */
export function setZoteroConnector(fn: ((url: string) => Promise<ZoteroCaller>) | null): void {
  connector = fn ?? connect;
}

/**
 * Makes independent groups of calls (each group about its own item), one after another, through one connection. A
 * call refused or cut off ends its group (the group's later calls aren't made) but not the others. For writes a
 * person asked for on the admin page, such as the Citekeys tab's. Returns one result per group: its last call made.
 */
export async function callEach(s: Stores, groups: Call[][]): Promise<{ call: Call; ok: boolean; error?: string; refused?: boolean; made: number }[]> {
  if (!s.config.zoteroMcpUrl) throw new ZoteroMcpError("Writing to Zotero from this page is off (PAPERS_ZOTERO_MCP_URL).");
  const zotero = await connector(s.config.zoteroMcpUrl);
  const out: { call: Call; ok: boolean; error?: string; refused?: boolean; made: number }[] = [];
  try {
    for (const group of groups) {
      let made = 0;
      for (const call of group) {
        try {
          await zotero.call(call.tool, call.arguments);
          made += 1;
          if (made === group.length) out.push({ call, ok: true, made });
        } catch (error) {
          out.push({ call, ok: false, error: (error as Error).message.slice(0, 300), refused: error instanceof ToolRefused, made });
          break;
        }
      }
    }
  } finally {
    await zotero.close().catch(() => {});
  }
  return out;
}

/** The new item's key in zotero_add_item's report: its "Item key: `KEY`" line. */
export function addedKey(text: string): string | null {
  return text.match(/Item key:\s*`([A-Z0-9]{8})`/)?.[1] ?? null;
}

/** A prepared row's calls: stored as the list itself, or with the error of a send that stopped part way. */
export function preparedCalls(detail: string | null): { calls: Call[]; error?: string; started?: boolean } {
  if (!detail) return { calls: [] };
  const d = JSON.parse(detail) as Call[] | { calls: Call[]; error?: string; started?: boolean };
  return Array.isArray(d) ? { calls: d } : d;
}

const hasPlaceholder = (v: unknown): boolean => v === ADDED_KEY || (Array.isArray(v) && v.includes(ADDED_KEY));
const fill = (call: Call, key: string): Call => ({
  ...call,
  arguments: Object.fromEntries(Object.entries(call.arguments).map(([k, v]) => [k, v === ADDED_KEY ? key : Array.isArray(v) ? v.map((x) => (x === ADDED_KEY ? key : x)) : v])),
});

/**
 * Where a filing's send stands, from its intake row: "sending" while a press makes its calls, "stalled" when a send
 * was cut off mid-call (zotero-mcp unreachable or gone mid-call, an add with no key in its reply, or a server that
 * stopped while sending, seen as a claim older than SENDING_LAPSE). A stalled filing may or may not have had its last
 * call made, so it is never retried on its own: a person checks Zotero, then retries it or marks it sent.
 */
export function sendState(row: { status: string; updated_at?: string | null }): "sending" | "stalled" | null {
  if (row.status === "stalled") return "stalled";
  if (row.status !== "sending") return null;
  return row.updated_at && Date.parse(row.updated_at) < Date.now() - SENDING_LAPSE ? "stalled" : "sending";
}

/** What a filing does or did: the record it files as, whether it adds a paper or attaches to one, and its send. */
export function filingOf(row: { status: string; title: string | null; doi: string | null; item_key: string | null; detail: string | null; updated_at?: string | null }) {
  const pending = row.status === "sent" ? null : preparedCalls(row.detail);
  const adds = pending ? pending.calls.some((c) => c.tool === "zotero_add_item") : false;
  const send = sendState(row);
  const cite = pending?.calls.find((c) => c.tool === "zotero_update_item")?.arguments.fields as { citation_key?: unknown } | undefined;
  return {
    record_title: row.title, doi: row.doi, paper: row.item_key,
    does: row.status === "sent" ? "sent" : send ?? (adds ? "add" : "attach"),
    ...(send === "stalled" ? { next: pending?.calls[0]?.tool ?? null } : {}),
    ...(pending?.error ? { error: pending.error } : {}),
    ...(typeof cite?.citation_key === "string" ? { citekey: cite.citation_key } : {}),
  };
}

export interface Sent { ident: string; ok: boolean; item_key?: string | null; error?: string; stalled?: boolean }

/**
 * Makes the calls of the filings named (idents), in order, and marks each "sent" once all its calls are made. The
 * refresh that follows shows a sent file as filed. Only prepared filings are sent; retry: true sends stalled ones
 * too, once a person has checked Zotero.
 *
 * Each filing is claimed (→ sending) in one UPDATE just before its calls, and every call made renews the claim, so
 * a second press, another tab, or an agent (file_uploads, file_calibre_papers) finds it claimed and leaves it. A
 * call zotero-mcp refuses was not made: the filing goes back to prepared with the error. A call cut off on the way
 * may have been made: the filing stalls, for a person.
 */
export async function sendPrepared(s: Stores, idents: string[], by?: string, options: { retry?: boolean } = {}): Promise<Sent[]> {
  if (!s.config.zoteroMcpUrl) throw new ZoteroMcpError("Filing from this page is off (PAPERS_ZOTERO_MCP_URL); ask an agent to make the calls instead.");
  const get = s.data.prepare("SELECT ident, status, item_key, detail, updated_at FROM intake WHERE ident = ?");
  const claim = s.data.prepare(`UPDATE intake SET status = 'sending', updated_by = ?, updated_at = ? WHERE ident = ? AND (status = 'prepared'
    OR (? AND (status = 'stalled' OR (status = 'sending' AND updated_at < ?))))`);
  const save = s.data.prepare("UPDATE intake SET status = ?, item_key = COALESCE(?, item_key), detail = ?, updated_by = ?, updated_at = ? WHERE ident = ?");
  type Row = { ident: string; status: string; item_key: string | null; detail: string | null; updated_at: string };
  const out: Sent[] = [];
  let zotero: ZoteroCaller | null = null;
  try {
    for (const ident of [...new Set(idents)]) {
      const before = get.get(ident) as Row | undefined;
      if (!before) continue;
      const lapsed = new Date(Date.now() - SENDING_LAPSE).toISOString();
      if (!claim.run(by ?? null, now(), ident, options.retry ? 1 : 0, lapsed).changes) {
        const st = sendState(before);
        if (st === "sending") out.push({ ident, ok: false, error: "Being filed by another press already." });
        else if (st === "stalled") out.push({ ident, ok: false, stalled: true, error: "Its last send was cut off: check Zotero, then retry it or mark it sent." });
        continue;
      }
      if (!zotero) {
        try {
          zotero = await connector(s.config.zoteroMcpUrl);
        } catch (error) {
          // Nothing was called: the filing goes back as it was.
          save.run(before.status === "sending" ? "stalled" : before.status, before.item_key, before.detail, by ?? null, now(), ident);
          throw error;
        }
      }
      let { calls, started = false } = preparedCalls(before.detail);
      let key = before.item_key;
      try {
        while (calls.length) {
          const call = key ? fill(calls[0], key) : calls[0];
          if (Object.values(call.arguments).some(hasPlaceholder)) throw new ToolRefused(`${call.tool} needs the key zotero_add_item returns, and there isn't one.`);
          let text: string;
          try {
            text = await zotero.call(call.tool, call.arguments);
          } catch (error) {
            if (error instanceof ToolRefused) throw error;
            throw new CutOff(`${call.tool} was cut off (${(error as Error).message}); it may have been made.`);
          }
          let rest = calls.slice(1);
          if (call.tool === "zotero_add_item") {
            key = addedKey(text);
            if (!key) throw new CutOff(`zotero_add_item made or found an item but didn't say which: ${text.slice(0, 300)}`);
            if (/Already in library/i.test(text)) rest = rest.filter((c) => c.when !== "added");
          }
          calls = rest.map((c) => (key ? fill(c, key) : c));
          started = true;
          save.run("sending", key, JSON.stringify({ calls, started }), by ?? null, now(), ident);
        }
        save.run("sent", key, JSON.stringify({ sent_at: now() }), by ?? null, now(), ident);
        out.push({ ident, ok: true, item_key: key });
      } catch (error) {
        const message = (error as Error).message;
        const stalled = error instanceof CutOff;
        // Refused: not made, so the filing is prepared again with the calls left. Cut off: a person decides.
        save.run(stalled ? "stalled" : "prepared", key, JSON.stringify({ calls, error: message, started: started || stalled }), by ?? null, now(), ident);
        out.push({ ident, ok: false, item_key: key, error: message, ...(stalled ? { stalled } : {}) });
        if (!(error instanceof ToolRefused || error instanceof CutOff)) throw error;
      }
    }
  } finally {
    await zotero?.close().catch(() => undefined);
  }
  return out;
}

/** A stalled filing a person found complete in Zotero: marked sent, so the refresh can show it filed. */
export function markSent(s: Stores, idents: string[], by?: string): number {
  const mark = s.data.prepare("UPDATE intake SET status = 'sent', detail = ?, updated_by = ?, updated_at = ? WHERE ident = ? AND (status = 'stalled' OR (status = 'sending' AND updated_at < ?))");
  const lapsed = new Date(Date.now() - SENDING_LAPSE).toISOString();
  return idents.reduce((n, ident) => n + mark.run(JSON.stringify({ sent_at: now(), marked: true }), by ?? null, now(), ident, lapsed).changes, 0);
}
