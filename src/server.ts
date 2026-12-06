import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { JWTVerifyGetKey } from "jose";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { AccessError, type RequestAccessConfig, authorizeRequest, requestAccessConfig } from "./http-access.js";
import { VERSION, createServer } from "./mcp.js";
import { isPublicPath, renderPublic } from "./public/site.js";
import { publicStore } from "./public/store.js";
import { adminDashboard, adminIntake, adminPapers, type AdminContext } from "./web/admin.js";
import { FAVICON } from "./web/layout.js";
import { type Stores, papersFeed, papersStatus } from "./papers.js";

/**
 * Streamable HTTP at /mcp (stateless: a fresh server per request, JSON responses), on holdings-mcp's pattern.
 * Direct LAN requests need nothing. Through Cloudflare, the public catalogue needs no sign-in and everything else
 * needs a verified Access token.
 *   GET /health                 version, counts, errors, and what the last deploy installed
 *   GET /api/holdings/papers    LAN only: holdings-mcp's feed of papers with text, with an ETag
 *   POST /api/refresh           LAN only: sync and index now (after filing a paper through zotero-mcp)
 *   GET /admin[/papers|/intake] the admin pages (read only); /intake redirects there
 *   GET /, /papers, /papers/<key>, /site.json, /api/public/citekeys
 *                               with PAPERS_PUBLIC=catalogue, the public catalogue (src/public/site.ts); without it,
 *                               / redirects to /admin
 * PAPERS_PUBLIC_PORT optionally adds a listener that serves the public catalogue and nothing else.
 */

export interface ServeOptions {
  host: string;
  port: number;
  access?: RequestAccessConfig;
  accessKeys?: JWTVerifyGetKey;
  refreshNow?: () => Promise<void>;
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
  const catalogue = s.config.public.level === "catalogue" ? publicStore(s.config.public.file) : null;
  const isPublic = (pathname: string) => catalogue !== null && isPublicPath(pathname);
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      const who = await authorizeRequest(req, url.pathname, access, options.accessKeys, isPublic);
      // The catalogue first: it's all an anonymous visitor through the tunnel may reach. On the LAN or signed in,
      // the pages say they're a preview.
      if (catalogue && isPublic(url.pathname)) return sendPublic(req, res, catalogue(), url, who.via !== "public");
      if (url.pathname === "/health") return void res.writeHead(200, json).end(JSON.stringify(health(s)));
      if (url.pathname.startsWith("/api/")) {
        if (who.via !== "lan") return void res.writeHead(404, json).end(JSON.stringify({ error: "Not found." }));
        if (url.pathname === "/api/holdings/papers") {
          if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405, { ...json, allow: "GET, HEAD" }).end();
          const feed = papersFeed(s);
          if (req.headers["if-none-match"] === feed.etag) return void res.writeHead(304, { etag: feed.etag }).end();
          return void res.writeHead(200, { "content-type": "application/json", etag: feed.etag }).end(req.method === "HEAD" ? undefined : feed.body);
        }
        if (url.pathname === "/api/refresh") {
          if (req.method !== "POST") return void res.writeHead(405, { ...json, allow: "POST" }).end(JSON.stringify({ error: "POST to refresh." }));
          if (!options.refreshNow) return void res.writeHead(503, json).end(JSON.stringify({ error: "This server doesn't refresh." }));
          await options.refreshNow();
          return void res.writeHead(200, json).end(JSON.stringify(health(s)));
        }
        return void res.writeHead(404, json).end(JSON.stringify({ error: "Not found." }));
      }
      if (url.pathname === "/favicon.svg") return void res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" }).end(FAVICON);
      if (url.pathname === "/" || url.pathname === "/intake") {
        return void res.writeHead(302, { location: url.pathname === "/" ? "/admin" : "/admin/intake" }).end();
      }
      if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) {
        if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405, { allow: "GET, HEAD" }).end();
        const html = await adminHtml(s, url, { who: "email" in who ? who.email : who.via === "lan" ? "LAN" : undefined });
        if (html === null) return void res.writeHead(404, { "content-type": "text/plain" }).end("Not found.");
        return void res.writeHead(200, PAGE_HEADERS).end(req.method === "HEAD" ? undefined : html);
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
      const mcp = createServer(s, () => email, options.refreshNow);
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

const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'",
};

async function adminHtml(s: Stores, url: URL, who: { who?: string }): Promise<string | null> {
  const p = s.config.public;
  const snap = p.level === "catalogue" ? publicStore(p.file)() : null;
  const meta = (k: string) => (snap?.prepare("SELECT value FROM meta WHERE key = ?").pluck().get(k) as string | undefined) ?? null;
  const c: AdminContext = {
    ...who, publicLevel: p.level, publicUrl: p.url || null, publicBuiltAt: meta("built_at"),
    publicPapers: snap ? (snap.prepare("SELECT COUNT(*) FROM papers").pluck().get() as number) : null,
  };
  snap?.close();
  const path = url.pathname.replace(/\/+$/, "");
  if (path === "/admin") return adminDashboard(s, c);
  if (path === "/admin/papers") return adminPapers(s, c, url.searchParams);
  if (path === "/admin/intake") return adminIntake(s, c);
  return null;
}

/** A public catalogue page from the snapshot, or a 404 when the path isn't one. */
function sendPublic(req: http.IncomingMessage, res: http.ServerResponse, db: Parameters<typeof renderPublic>[0], url: URL, preview: boolean): void {
  if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405, { allow: "GET, HEAD" }).end();
  const out = renderPublic(db, url, preview);
  if (!out) return void res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found.");
  const headers: Record<string, string> = {
    ...PAGE_HEADERS, "content-type": out.type, "cache-control": preview ? "no-store" : "public, max-age=300",
    ...(out.etag ? { etag: out.etag } : {}), ...out.headers,
  };
  if (out.etag && req.headers["if-none-match"] === out.etag) return void res.writeHead(304, { etag: out.etag }).end();
  res.writeHead(out.status, headers).end(req.method === "HEAD" ? undefined : out.body);
}

/**
 * An optional listener (PAPERS_PUBLIC_PORT) for the public catalogue alone, with no sign-in: the pages
 * src/public/site.ts renders from the snapshot, and nothing else. The main port serves the same pages at /.
 */
export function servePublic(s: Stores, host: string, port: number): Promise<http.Server> {
  const store = publicStore(s.config.public.file);
  const server = http.createServer((req, res) => {
    try {
      sendPublic(req, res, store(), new URL(req.url ?? "/", "http://localhost"), false);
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
