import { createHash } from "node:crypto";
import { unzipSync } from "fflate";

/**
 * Zotero's WebDAV file store (docs/zotero-webdav.md), read with the read-only papers login. Zotero keeps each
 * attachment as <key>.zip, holding the one file, beside a <key>.prop with its md5 and mtime.
 */

export interface WebDavConfig { url: string; username: string; password: string }

export class FileMissing extends Error {}

function auth(config: WebDavConfig): string {
  return `Basic ${Buffer.from(`${config.username}:${config.password}`).toString("base64")}`;
}

/** The file in a Zotero attachment zip: the member named as the attachment is, else its one PDF, else the largest. */
export function unzipAttachment(zip: Uint8Array, filename: string | null): Uint8Array {
  const members = Object.entries(unzipSync(zip)).filter(([name]) => !name.endsWith("/"));
  if (!members.length) throw new Error("the zip holds no file");
  const named = filename ? members.find(([name]) => name.split("/").pop() === filename) : undefined;
  const pdfs = members.filter(([name]) => name.toLowerCase().endsWith(".pdf"));
  const [, data] = named ?? (pdfs.length === 1 ? pdfs[0] : members.sort((a, b) => b[1].length - a[1].length)[0]);
  return data;
}

export const md5 = (data: Uint8Array) => createHash("md5").update(data).digest("hex");

/** An attachment's file, from <key>.zip. FileMissing when the server has no such zip. */
export async function fetchAttachment(config: WebDavConfig, key: string, filename: string | null, timeoutMs = 120_000): Promise<Uint8Array> {
  const url = new URL(`${encodeURIComponent(key)}.zip`, config.url);
  const res = await fetch(url, { headers: { authorization: auth(config) }, signal: AbortSignal.timeout(timeoutMs) });
  if (res.status === 404) {
    await res.body?.cancel();
    throw new FileMissing(`${key}.zip is not on the WebDAV server`);
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`the WebDAV server answered ${res.status} for ${key}.zip`);
  }
  return unzipAttachment(new Uint8Array(await res.arrayBuffer()), filename);
}

/** How many attachment zips the server holds (PROPFIND, depth 1), for status; null when it doesn't answer. */
export async function countZips(config: WebDavConfig, timeoutMs = 30_000): Promise<number | null> {
  try {
    const res = await fetch(config.url, { method: "PROPFIND", headers: { authorization: auth(config), depth: "1" }, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status !== 207) {
      await res.body?.cancel();
      return null;
    }
    return ((await res.text()).match(/<(?:\w+:)?href>[^<]*\.zip<\/(?:\w+:)?href>/gi) ?? []).length;
  } catch {
    return null;
  }
}
