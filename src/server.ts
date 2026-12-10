import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { JWTVerifyGetKey } from "jose";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { filedFeed } from "./calibre.js";
import { saveUpload, uploadFile } from "./uploads.js";
import { anchorChanges, deleteAnchor, itemsFeed, storeAnchor, verifyPassage, type ApiAnswer } from "./anchors.js";
import { AccessError, type RequestAccessConfig, authorizeRequest, requestAccessConfig } from "./http-access.js";
import { VERSION, createServer } from "./mcp.js";
import { renderPublic } from "./public/site.js";
import { refreshMirror } from "./refresh.js";
import { publicStore } from "./public/store.js";
import { adminDashboard, adminIntake, adminPapers, adminUpload, type AdminContext } from "./web/admin.js";
import { adminAbout } from "./web/about.js";
import { adminChanges, adminSyncLog } from "./web/history.js";
import { citekeyAction } from "./citekeys.js";
import { adminCitekeys, adminCollections, adminHealth, adminJournals } from "./web/library.js";
import { adminQuotes } from "./web/quotes.js";
import { INTAKE_CSP_SCRIPT, calibreAction, uploadAction } from "./web/intakeForms.js";
import { FAVICON } from "./web/layout.js";
import { ZoteroMcpError } from "./zoteroMcp.js";
import type { ReaderAdjustRequest } from "@jmajerus/reader";
import { QuoteMcpError, adjustReaderQuote, publicFlags, saveReaderQuote } from "./quoteMcp.js";
import { READER_CSP, adminPaper, readerPage, readerPages, readerTarget } from "./web/reading.js";
import { type Stores, ToolError, papersFeed, papersStatus } from "./papers.js";

/**
 * Streamable HTTP at /mcp (stateless: a fresh server per request, JSON responses), on holdings-mcp's pattern.
 * Through Cloudflare every request needs a verified Access token; direct LAN requests don't.
 *   GET /health                 version, counts, errors, and what the last deploy installed
 *   GET /api/holdings/papers    LAN only: holdings-mcp's feed of papers with text, with an ETag
 *   POST /api/refresh           LAN only: sync and index now (after filing a paper through zotero-mcp)
 *   POST /api/verify, POST /api/anchors, DELETE /api/anchors/<quote_id>, GET /api/anchors/changes?since=N,
 *   GET /api/papers/items       LAN only: quote-mcp's checks and anchors, and its list of papers with text (src/anchors.ts)
 *   GET /api/uploads/<sha256>.pdf  LAN only: a PDF in the upload-paper folder, for zotero-mcp to attach (src/uploads.ts)
 *   GET /api/papers/filed       LAN only: corpus-mcp's list of Calibre records filed and indexed here, or returned (src/calibre.ts)
 *   GET /admin[/papers|/intake] the admin pages (read only); / and /intake redirect there
 *   POST /admin/refresh         the dashboard's "Sync with Zotero now": holdings-mcp's mirror, then a refresh here
 *   POST /admin/intake/uploads/file?name=  the intake page's upload: a PDF's bytes into the upload-paper folder
 *   POST /admin/intake/(uploads|calibre)  the intake page's forms: look up, file through zotero-mcp, skip or return
 *   POST /admin/citekeys                  the Citekeys tab: write the ticked proposed citekeys to Zotero through zotero-mcp
 *                               (src/web/intakeForms.ts); back to the page with what was done
 *   GET /admin/papers/<key>[/read|/pages]
 *                               a paper's page, the Reader over its PDF, and the Reader's JSON (src/web/reading.ts)
 *   POST /admin/papers/<pdf>/quotes[/<id>]  the Reader's save, or its move of a saved quote's ends, to quote-mcp (src/quoteMcp.ts)
 *   (/admin/quotes asks quote-mcp's POST /api/papers/public which quotes its public site shows, on each view)
 *   GET /admin/quotes/<id>      redirects to the quote in quote-mcp's admin
 * With PAPERS_PUBLIC=catalogue, a second listener (PAPERS_PUBLIC_PORT) serves the public catalogue and nothing else.
 */

export interface ServeOptions {
  host: string;
  port: number;
  access?: RequestAccessConfig;
  accessKeys?: JWTVerifyGetKey;
  refreshNow?: (trigger?: string) => Promise<void>;
}

export function health(s: Stores) {
  let deployed: unknown = null;
  try {
    deployed = JSON.parse(fs.readFileSync(path.join(path.dirname(s.config.dataDbPath), "deployed.json"), "utf8"));
  } catch { /* No deployment record in development. */ }
  const status = papersStatus(s);
  return {
    ok: true, version: VERSION, papers: status.papers, files: status.files,
    errors: [status.zotero.error, status.last_index.error, status.public_catalogue.error].filter(Boolean), deployed,
  };
}

export function serveHttp(s: Stores, options: ServeOptions): Promise<http.Server> {
  const access = options.access ?? requestAccessConfig(process.env, ["papers-mcp", "papers-mcp.localdomain"]);
  const json = { "content-type": "application/json", "cache-control": "no-store" };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      const who = await authorizeRequest(req, url.pathname, access, options.accessKeys);
      if (url.pathname === "/health") return void res.writeHead(200, json).end(JSON.stringify(health(s)));
      if (url.pathname.startsWith("/api/")) {
        if (who.via !== "lan") return void res.writeHead(404, json).end(JSON.stringify({ error: "Not found." }));
        if (url.pathname === "/api/holdings/papers") {
          if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405, { ...json, allow: "GET, HEAD" }).end();
          const feed = papersFeed(s);
          if (req.headers["if-none-match"] === feed.etag) return void res.writeHead(304, { etag: feed.etag }).end();
          return void res.writeHead(200, { "content-type": "application/json", etag: feed.etag }).end(req.method === "HEAD" ? undefined : feed.body);
        }
        if (url.pathname === "/api/papers/items" || url.pathname === "/api/papers/filed") {
          if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405, { ...json, allow: "GET, HEAD" }).end();
          const feed = url.pathname === "/api/papers/items" ? itemsFeed(s) : filedFeed(s);
          if (req.headers["if-none-match"] === feed.etag) return void res.writeHead(304, { etag: feed.etag }).end();
          return void res.writeHead(200, { "content-type": "application/json", etag: feed.etag }).end(req.method === "HEAD" ? undefined : feed.body);
        }
        const upload = url.pathname.match(/^\/api\/uploads\/([0-9a-f]{64})\.pdf$/);
        if (upload) {
          if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405, { allow: "GET, HEAD" }).end();
          const bytes = uploadFile(s, upload[1]);
          if (!bytes) return void res.writeHead(404, json).end(JSON.stringify({ error: "No such file in the upload-paper folder." }));
          return void res.writeHead(200, { "content-type": "application/pdf", "content-length": String(bytes.length), "cache-control": "no-store" })
            .end(req.method === "HEAD" ? undefined : bytes);
        }
        const answer = await quoteApi(s, req, url);
        if (answer) {
          if (answer.status === 204) return void res.writeHead(204).end();
          return void res.writeHead(answer.status, json).end(JSON.stringify(answer.body));
        }
        if (url.pathname === "/api/refresh") {
          if (req.method !== "POST") return void res.writeHead(405, { ...json, allow: "POST" }).end(JSON.stringify({ error: "POST to refresh." }));
          if (!options.refreshNow) return void res.writeHead(503, json).end(JSON.stringify({ error: "This server doesn't refresh." }));
          await options.refreshNow("api");
          return void res.writeHead(200, json).end(JSON.stringify(health(s)));
        }
        return void res.writeHead(404, json).end(JSON.stringify({ error: "Not found." }));
      }
      if (url.pathname === "/favicon.svg") return void res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" }).end(FAVICON);
      if (url.pathname === "/" || url.pathname === "/intake") {
        return void res.writeHead(302, { location: url.pathname === "/" ? "/admin" : "/admin/intake" }).end();
      }
      if (url.pathname === "/admin/refresh") {
        if (req.method !== "POST") return void res.writeHead(405, { allow: "POST" }).end();
        // Only from this site's own pages: a page elsewhere can't make the browser start a sync.
        if (!sameOrigin(req)) return void res.writeHead(403, { "content-type": "text/plain; charset=utf-8" }).end("Sync from the admin page.");
        if (!options.refreshNow) return void res.writeHead(503, { "content-type": "text/plain; charset=utf-8" }).end("This server doesn't refresh.");
        const mirror = await refreshMirror(s.config.zotero.apiBase);
        if (mirror) console.error(`Sync now: ${mirror}`);
        await options.refreshNow("button");
        return void res.writeHead(303, { location: `/admin?synced=${mirror ? "mirror_failed" : "1"}` }).end();
      }
      if (url.pathname === "/admin/intake/uploads/file") {
        if (req.method !== "POST") return void res.writeHead(405, { ...json, allow: "POST" }).end(JSON.stringify({ error: "POST a PDF." }));
        // Only from the intake page's own script, as the PDF's bytes.
        if (!sameOrigin(req)) return void res.writeHead(403, json).end(JSON.stringify({ error: "Upload from the intake page." }));
        if (!/^application\/(pdf|octet-stream)\b/.test(String(req.headers["content-type"] ?? ""))) return void res.writeHead(415, json).end(JSON.stringify({ error: "Send the PDF's bytes." }));
        let ok = false;
        let message: string;
        try {
          message = (await saveUpload(s, url.searchParams.get("name") ?? "upload.pdf", req)).message;
          ok = true;
        } catch (error) {
          message = error instanceof ToolError ? error.message : `Not saved: ${(error as Error).message}`;
          if (!(error instanceof ToolError)) console.error(`Upload: ${(error as Error).message}`);
        }
        // One notice for a batch: each file's message joins the one the page's script passes back.
        const token = remember({ uploads: message }, url.searchParams.get("then"));
        return void res.writeHead(ok ? 200 : 422, json).end(JSON.stringify({ ok, message, token }));
      }
      const form = url.pathname.match(/^\/admin\/intake\/(uploads|calibre)$/);
      if (form) {
        const text = { "content-type": "text/plain; charset=utf-8" };
        if (req.method !== "POST") return void res.writeHead(405, { allow: "POST" }).end();
        // Only from the intake page itself: a page elsewhere can't make the browser file anything.
        if (!sameOrigin(req)) return void res.writeHead(403, text).end("File from the intake page.");
        const fields = await readForm(req);
        if (!fields) return void res.writeHead(413, text).end("Too much in one form.");
        const section = form[1] as "uploads" | "calibre";
        let message: string;
        let sync = false;
        try {
          ({ message, sync } = await (section === "uploads" ? uploadAction : calibreAction)(s, fields, savedBy(who)));
        } catch (error) {
          if (!(error instanceof ToolError || error instanceof ZoteroMcpError)) throw error;
          message = error.message;
        }
        // Filed: the sync that shows them filed starts now, in the background, as the dashboard's button does.
        if (sync && options.refreshNow) {
          const refreshNow = options.refreshNow;
          void refreshMirror(s.config.zotero.apiBase).then(() => refreshNow("filing")).catch((error) => console.error(`Sync after filing: ${(error as Error).message}`));
        }
        const back = section === "uploads" ? "/admin/upload" : "/admin/intake";
        return void res.writeHead(303, { location: `${back}?done=${remember({ [section]: message })}${section === "calibre" ? "#calibre" : ""}` }).end();
      }
      if (url.pathname === "/admin/citekeys" && req.method === "POST") {
        const text = { "content-type": "text/plain; charset=utf-8" };
        // Only from the Citekeys tab itself: a page elsewhere can't make the browser write to Zotero.
        if (!sameOrigin(req)) return void res.writeHead(403, text).end("Write citekeys from the Citekeys tab.");
        const fields = await readForm(req);
        if (!fields) return void res.writeHead(413, text).end("Too much in one form.");
        let message: string;
        let sync = false;
        try {
          ({ message, sync } = await citekeyAction(s, fields));
        } catch (error) {
          if (!(error instanceof ZoteroMcpError)) throw error;
          message = error.message;
        }
        if (sync && options.refreshNow) {
          const refreshNow = options.refreshNow;
          void refreshMirror(s.config.zotero.apiBase).then(() => refreshNow("citekeys")).catch((error) => console.error(`Sync after citekeys: ${(error as Error).message}`));
        }
        return void res.writeHead(303, { location: `/admin/citekeys?done=${remember({ citekeys: message })}` }).end();
      }
      const save = url.pathname.match(/^\/admin\/papers\/([^/]+)\/quotes(?:\/(\d{1,15}))?$/);
      if (save) {
        if (req.method !== "POST") return void res.writeHead(405, { ...json, allow: "POST" }).end(JSON.stringify({ error: "POST a quote." }));
        // Only from the Reader's own page, as JSON.
        if (!sameOrigin(req)) return void res.writeHead(403, json).end(JSON.stringify({ error: "Save from the Reader." }));
        if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return void res.writeHead(415, json).end(JSON.stringify({ error: "Send JSON." }));
        const body = await readJson(req);
        const answer = save[2] ? await adjustQuote(s, decodeURIComponent(save[1]), Number(save[2]), body, savedBy(who))
          : await saveQuote(s, decodeURIComponent(save[1]), body, savedBy(who));
        return void res.writeHead(answer.status, json).end(JSON.stringify(answer.body));
      }
      const quote = url.pathname.match(/^\/admin\/quotes\/(\d+)$/);
      if (quote) {
        if (!s.config.quoteMcpUrl) return void res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Quotes are kept in quote-mcp, which isn't set up here (PAPERS_QUOTE_MCP_URL).");
        // quote-mcp's admin, on this request's host with quote-mcp's name when it came through the tunnel.
        const host = String(req.headers.host ?? "");
        const scheme = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim() || "http";
        const base = /^papers-mcp\.(?!localdomain)/.test(host) ? `${scheme}://${host.replace(/^papers-mcp/, "quote-mcp")}` : s.config.quoteMcpUrl;
        return void res.writeHead(302, { location: `${base}/admin/quotes/${quote[1]}` }).end();
      }
      if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) {
        if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405, { allow: "GET, HEAD" }).end();
        const answer = await adminHtml(s, url, { who: "email" in who ? who.email : who.via === "lan" ? "LAN" : undefined });
        const body = (text: string) => (req.method === "HEAD" ? undefined : text);
        if (answer === null) return void res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end(body("Not found."));
        if ("redirect" in answer) return void res.writeHead(302, { location: answer.redirect }).end();
        if ("missing" in answer) return void res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end(body(answer.missing));
        if ("json" in answer) return void res.writeHead(200, json).end(body(JSON.stringify(answer.json)));
        return void res.writeHead(200, { ...PAGE_HEADERS, ...(answer.csp ? { "content-security-policy": answer.csp } : {}) }).end(body(answer.html));
      }
      if (url.pathname !== "/mcp") return void res.writeHead(404).end();
      if (req.method === "OPTIONS") return void res.writeHead(204).end();
      if (req.method !== "POST") {
        // Stateless: no server-initiated stream (GET) and no sessions to end (DELETE).
        return void res.writeHead(405, { allow: "POST, OPTIONS", "content-type": "application/json" }).end(JSON.stringify({
          jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null,
        }));
      }
      const email = "email" in who ? who.email : who.via === "lan" ? "lan" : undefined;
      const mcp = createServer(s, () => email, options.refreshNow ? () => options.refreshNow!("mcp") : undefined);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      if (error instanceof AccessError) {
        if (!res.headersSent) res.writeHead(error.status, json).end(JSON.stringify({ error: error.message }));
        return;
      }
      console.error(error);
      if (!res.headersSent) res.writeHead(500).end();
    }
  });
  return new Promise((resolve) => server.listen(options.port, options.host, () => {
    const a = server.address();
    console.error(`papers-mcp ${VERSION} listening on ${typeof a === "object" && a ? `${a.address}:${a.port}` : options.port} (/mcp, /health)`);
    resolve(server);
  }));
}

const MAX_BODY = 64 * 1024;

/** A JSON request body, or undefined when it is too large or not JSON. */
/** A form post's fields, or null past MAX_BODY. */
async function readForm(req: http.IncomingMessage): Promise<URLSearchParams | null> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk as Buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

/**
 * What an intake form did, for the page it redirects to: kept here by a random token for ten minutes, so the page
 * shows only messages this server wrote.
 */
type Done = { uploads?: string; calibre?: string; citekeys?: string };
const notices = new Map<string, { at: number; done: Done }>();
function remember(done: Done, then: string | null = null): string {
  const cutoff = Date.now() - 600_000;
  for (const [k, v] of notices) if (v.at < cutoff) notices.delete(k);
  const earlier = then ? notices.get(then) : undefined;
  if (earlier && then) {
    earlier.done = { ...earlier.done, ...(done.uploads ? { uploads: [earlier.done.uploads, done.uploads].filter(Boolean).join(" ") } : {}), ...(done.calibre ? { calibre: done.calibre } : {}) };
    earlier.at = Date.now();
    return then;
  }
  const token = randomBytes(9).toString("base64url");
  notices.set(token, { at: Date.now(), done });
  return token;
}
const recall = (token: string | null): Done => (token ? notices.get(token)?.done ?? {} : {});

const INTAKE_CSP = `default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; script-src ${INTAKE_CSP_SCRIPT}; connect-src 'self'; form-action 'self'; frame-ancestors 'none'`;

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return undefined;
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  }
}

/** quote-mcp's routes (src/anchors.ts); null when the path is none of them. */
async function quoteApi(s: Stores, req: http.IncomingMessage, url: URL): Promise<ApiAnswer | null> {
  const method = (allowed: string): ApiAnswer => ({ status: 405, body: { error: `Use ${allowed}.` } });
  const body = async () => (await readJson(req)) ?? { __bad: true };
  const badBody = { status: 400, body: { error: "Send a JSON body of at most 64 KiB." } };
  if (url.pathname === "/api/verify") {
    if (req.method !== "POST") return method("POST");
    const b = await body();
    return isBad(b) ? badBody : verifyPassage(s, b);
  }
  if (url.pathname === "/api/anchors") {
    if (req.method !== "POST") return method("POST");
    const b = await body();
    return isBad(b) ? badBody : storeAnchor(s, b);
  }
  if (url.pathname === "/api/anchors/changes") {
    if (req.method !== "GET") return method("GET");
    return anchorChanges(s, url.searchParams.get("since"));
  }
  const one = url.pathname.match(/^\/api\/anchors\/(\d+)$/);
  if (one) {
    if (req.method !== "DELETE") return method("DELETE");
    return deleteAnchor(s, Number(one[1]));
  }
  return null;
}

/** Who saves a quote: the Access email, else the Access subject; "LAN" only for a request that came over the LAN. */
export function savedBy(who: { via: string; email?: string; subject?: string }): string {
  if (who.via === "lan") return "LAN";
  return who.email || `access:${who.subject}`;
}

/** The Reader's save: the selection, checked and saved by quote-mcp as the person signed in. */
async function saveQuote(s: Stores, id: string, body: unknown, by: string): Promise<ApiAnswer> {
  if (!s.config.quoteMcpUrl) return { status: 503, body: { saved: false, reason: "Saving quotes needs quote-mcp (PAPERS_QUOTE_MCP_URL)." } };
  const target = readerTarget(s, id);
  if (!target || target.redirect) return { status: 404, body: { saved: false, reason: "No indexed PDF here." } };
  const b = (typeof body === "object" && body !== null ? body : {}) as { text?: unknown; page?: unknown; comment?: unknown; tags?: unknown; request_id?: unknown };
  if (typeof b.text !== "string" || !b.text.trim()) return { status: 400, body: { saved: false, reason: "Send the text to save." } };
  try {
    return {
      status: 200,
      body: await saveReaderQuote(s, s.config.quoteMcpUrl, target.item.key, {
        text: b.text, ...(Number.isInteger(b.page) ? { page: b.page as number } : {}), ...(typeof b.comment === "string" && b.comment ? { comment: b.comment } : {}),
        ...(Array.isArray(b.tags) ? { tags: b.tags.map(String) } : {}), ...(typeof b.request_id === "string" ? { request_id: b.request_id } : {}),
      }, by),
    };
  } catch (error) {
    if (error instanceof QuoteMcpError) return { status: 502, body: { saved: false, reason: error.message } };
    throw error;
  }
}

/** Whether these are a quote's ends: whole pages from 1, and whole offsets from 0. */
function isEnds(at: unknown): at is ReaderAdjustRequest["at"] {
  if (typeof at !== "object" || at === null) return false;
  const { start_page, start_offset, end_page, end_offset } = at as Record<string, unknown>;
  const from = (n: unknown, least: number) => Number.isSafeInteger(n) && (n as number) >= least;
  return from(start_page, 1) && from(start_offset, 0) && from(end_page, 1) && from(end_offset, 0);
}

/** The Reader's handles: a saved quote's new ends, checked and saved by quote-mcp as the person signed in. */
async function adjustQuote(s: Stores, id: string, quote: number, body: unknown, by: string): Promise<ApiAnswer> {
  const no = (status: number, reason: string): ApiAnswer => ({ status, body: { saved: false, reason, error: reason } });
  if (!s.config.quoteMcpUrl) return no(503, "Moving a quote's ends needs quote-mcp (PAPERS_QUOTE_MCP_URL).");
  const target = readerTarget(s, id);
  if (!target || target.redirect) return no(404, "No indexed PDF here.");
  const b = (typeof body === "object" && body !== null ? body : {}) as Partial<ReaderAdjustRequest>;
  // Checked as quote-mcp checks them: its 400 would otherwise read as quote-mcp failing (502).
  if (typeof b.text !== "string" || !b.text.trim() || typeof b.was !== "string" || !b.was.trim()) return no(400, "Send text and was: the words between the new ends, and those highlighted before.");
  if (!isEnds(b.at)) return no(400, "Send at: { start_page, start_offset, end_page, end_offset }, pages from 1.");
  try {
    const answer = await adjustReaderQuote(s, s.config.quoteMcpUrl, target.item.key, quote, { text: b.text, was: b.was, at: b.at, request_id: typeof b.request_id === "string" ? b.request_id : "" }, by);
    return answer ? { status: 200, body: answer } : no(404, `Quote ${quote} isn't one of this paper's quotes.`);
  } catch (error) {
    if (error instanceof QuoteMcpError) return no(502, error.message);
    throw error;
  }
}

const isBad = (b: unknown) => typeof b === "object" && b !== null && "__bad" in b;

/** Whether a request came from this server's own pages, by Sec-Fetch-Site, else by Origin against Host. */
function sameOrigin(req: http.IncomingMessage): boolean {
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string") return site === "same-origin";
  const origin = req.headers.origin;
  if (typeof origin !== "string") return false;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'",
};

type AdminAnswer = { html: string; csp?: string } | { json: unknown } | { redirect: string } | { missing: string };

async function adminHtml(s: Stores, url: URL, who: { who?: string }): Promise<AdminAnswer | null> {
  const p = s.config.public;
  const snap = p.level === "catalogue" ? publicStore(p.file)() : null;
  const meta = (k: string) => (snap?.prepare("SELECT value FROM meta WHERE key = ?").pluck().get(k) as string | undefined) ?? null;
  const c: AdminContext = {
    ...who, publicLevel: p.level, publicUrl: p.url || null, publicBuiltAt: meta("built_at"),
    publicPapers: snap ? (snap.prepare("SELECT COUNT(*) FROM papers").pluck().get() as number) : null,
  };
  snap?.close();
  const path = url.pathname.replace(/\/+$/, "");
  if (path === "/admin") return { html: await adminDashboard(s, c, url.searchParams.get("synced")) };
  if (path === "/admin/papers") return { html: adminPapers(s, c, url.searchParams) };
  if (path === "/admin/intake") return { html: await adminIntake(s, c, recall(url.searchParams.get("done"))), csp: INTAKE_CSP };
  if (path === "/admin/upload") return { html: adminUpload(s, c, recall(url.searchParams.get("done"))), csp: INTAKE_CSP };
  if (path === "/admin/journals") return { html: adminJournals(s, c, url.searchParams) };
  if (path === "/admin/collections") return { html: adminCollections(s, c) };
  if (path === "/admin/citekeys") return { html: adminCitekeys(s, c, recall(url.searchParams.get("done")).citekeys ?? null) };
  if (path === "/admin/health") return { html: adminHealth(s, c) };
  if (path === "/admin/quotes") {
    const ids = s.data.prepare("SELECT quote_id FROM anchors").pluck().all() as number[];
    const pub = s.config.quoteMcpUrl && ids.length ? await publicFlags(s.config.quoteMcpUrl, ids) : null;
    return { html: adminQuotes(s, c, url.searchParams, pub) };
  }
  if (path === "/admin/changes") return { html: adminChanges(s, c, url.searchParams) };
  if (path === "/admin/sync") return { html: adminSyncLog(s, c, url.searchParams) };
  if (path === "/admin/about") return { html: await adminAbout(s, c, health(s).deployed) };
  const paper = path.match(/^\/admin\/papers\/([^/]+)(?:\/(read|pages))?$/);
  if (!paper) return null;
  const [, id, view] = paper;
  if (view === "pages") {
    const pages = await readerPages(s, id, url.searchParams);
    return pages ? { json: pages } : { missing: "No indexed PDF here." };
  }
  if (view === "read") {
    const reader = readerPage(s, c, id);
    return "html" in reader ? { html: reader.html, csp: READER_CSP } : reader;
  }
  const html = adminPaper(s, c, id);
  return html === null ? null : { html };
}

/**
 * The public catalogue's own listener: the pages src/public/site.ts renders from the snapshot, and nothing
 * else, with no sign-in. Point the public hostname here, never at the main port.
 */
export function servePublic(s: Stores, host: string, port: number): Promise<http.Server> {
  const store = publicStore(s.config.public.file);
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405, { allow: "GET, HEAD" }).end();
      const out = renderPublic(store(), url);
      if (!out) return void res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found.");
      const headers: Record<string, string> = {
        ...PAGE_HEADERS, "content-type": out.type, "cache-control": "public, max-age=300", ...(out.etag ? { etag: out.etag } : {}), ...out.headers,
      };
      if (out.etag && req.headers["if-none-match"] === out.etag) return void res.writeHead(304, { etag: out.etag }).end();
      res.writeHead(out.status, headers).end(req.method === "HEAD" ? undefined : out.body);
    } catch (error) {
      console.error(error);
      if (!res.headersSent) res.writeHead(500).end();
    }
  });
  return new Promise((resolve) => server.listen(port, host, () => {
    console.error(`papers-mcp public catalogue on ${host}:${port}`);
    resolve(server);
  }));
}

export async function serveStdio(s: Stores): Promise<void> {
  await createServer(s).connect(new StdioServerTransport());
}
