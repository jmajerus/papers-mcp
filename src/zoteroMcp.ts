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

/** How long a filing being sent stays claimed: past it, a server that stopped mid-send left it, and it can be retried. */
const SENDING_LAPSE = 15 * 60_000;

export interface Call { tool: string; arguments: Record<string, unknown> }

/** Something that makes one zotero-mcp tool call and returns its text, throwing when the tool reports an error. */
export interface ZoteroCaller { call(tool: string, args: Record<string, unknown>): Promise<string>; close(): Promise<void> }

export class ZoteroMcpError extends Error {}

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
      if (result.isError || /^\s*Error\b/.test(text)) throw new ZoteroMcpError(text.trim().slice(0, 500) || `${tool} failed.`);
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

/** The new item's key in zotero_add_item's report: its "Item key: `KEY`" line. */
export function addedKey(text: string): string | null {
  return text.match(/Item key:\s*`([A-Z0-9]{8})`/)?.[1] ?? null;
}

/** A prepared row's calls: stored as the list itself, or with the error of a send that stopped part way. */
export function preparedCalls(detail: string | null): { calls: Call[]; error?: string } {
  if (!detail) return { calls: [] };
  const d = JSON.parse(detail) as Call[] | { calls: Call[]; error?: string };
  return Array.isArray(d) ? { calls: d } : d;
}

const hasPlaceholder = (v: unknown): boolean => v === ADDED_KEY || (Array.isArray(v) && v.includes(ADDED_KEY));
const fill = (call: Call, key: string): Call => ({
  ...call,
  arguments: Object.fromEntries(Object.entries(call.arguments).map(([k, v]) => [k, v === ADDED_KEY ? key : Array.isArray(v) ? v.map((x) => (x === ADDED_KEY ? key : x)) : v])),
});

/** What a prepared or sent filing does: the record it files as, and whether it adds a paper or attaches to one. */
export function filingOf(row: { status: string; title: string | null; doi: string | null; item_key: string | null; detail: string | null }) {
  const prepared = row.status === "sent" ? null : preparedCalls(row.detail);
  const adds = prepared ? prepared.calls.some((c) => c.tool === "zotero_add_item") : false;
  return {
    record_title: row.title, doi: row.doi, paper: row.item_key,
    does: row.status === "sent" ? "sent" : adds ? "add" : "attach",
    ...(prepared?.error ? { error: prepared.error } : {}),
  };
}


export interface Sent { ident: string; ok: boolean; item_key?: string | null; error?: string }

/**
 * Makes the calls of the prepared intake rows named (idents), in order, and marks each "sent" once all of its
 * calls are made. A row that isn't prepared is left alone. The refresh that follows shows a sent file as filed.
 *
 * Each row is claimed first, prepared → sending, in one UPDATE: a second press (a double click, another tab) finds
 * it claimed and leaves it, so its calls are made once. A claim left by a server that stopped mid-send lapses after
 * SENDING_LAPSE, so the filing can be retried, from the call it stopped at.
 */
export async function sendPrepared(s: Stores, idents: string[], by?: string): Promise<Sent[]> {
  if (!s.config.zoteroMcpUrl) throw new ZoteroMcpError("Filing from this page is off (PAPERS_ZOTERO_MCP_URL); ask an agent to make the calls instead.");
  const lapsed = new Date(Date.now() - SENDING_LAPSE).toISOString();
  const claim = s.data.prepare("UPDATE intake SET status = 'sending', updated_at = ? WHERE ident = ? AND (status = 'prepared' OR (status = 'sending' AND updated_at < ?))");
  const get = s.data.prepare("SELECT ident, status, item_key, detail FROM intake WHERE ident = ?");
  const out: Sent[] = [];
  const rows: { ident: string; status: string; item_key: string | null; detail: string | null }[] = [];
  for (const ident of [...new Set(idents)]) {
    const before = get.get(ident) as { status: string } | undefined;
    if (claim.run(now(), ident, lapsed).changes) rows.push(get.get(ident) as (typeof rows)[number]);
    else if (before?.status === "sending") out.push({ ident, ok: false, error: "Being filed by another press already." });
  }
  if (!rows.length) return out;
  const save = s.data.prepare("UPDATE intake SET status = ?, item_key = COALESCE(?, item_key), detail = ?, updated_by = ?, updated_at = ? WHERE ident = ?");
  let zotero: ZoteroCaller;
  try {
    zotero = await connector(s.config.zoteroMcpUrl);
  } catch (error) {
    // Not reached: the claims go back, untouched.
    for (const row of rows) save.run("prepared", row.item_key, row.detail, by ?? null, now(), row.ident);
    throw error;
  }
  try {
    for (const row of rows) {
      let { calls } = preparedCalls(row.detail);
      let key = row.item_key;
      try {
        while (calls.length) {
          const call = key ? fill(calls[0], key) : calls[0];
          if (Object.values(call.arguments).some(hasPlaceholder)) throw new ZoteroMcpError(`${call.tool} needs the key zotero_add_item returns, and there isn't one.`);
          const text = await zotero.call(call.tool, call.arguments);
          if (call.tool === "zotero_add_item") {
            key = addedKey(text);
            if (!key) throw new ZoteroMcpError(`zotero_add_item didn't say which item it made: ${text.slice(0, 300)}`);
          }
          calls = calls.slice(1).map((c) => (key ? fill(c, key) : c));
          save.run("sending", key, JSON.stringify(calls), by ?? null, now(), row.ident);
        }
        save.run("sent", key, JSON.stringify({ sent_at: now() }), by ?? null, now(), row.ident);
        out.push({ ident: row.ident, ok: true, item_key: key });
      } catch (error) {
        // A refused call, or zotero-mcp gone mid-batch: this filing keeps the calls not yet made, and the rest go on.
        const message = (error as Error).message;
        save.run("prepared", key, JSON.stringify({ calls, error: message }), by ?? null, now(), row.ident);
        out.push({ ident: row.ident, ok: false, item_key: key, error: message });
      }
    }
  } finally {
    await zotero.close().catch(() => undefined);
  }
  return out;
}
