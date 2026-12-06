import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { JWTVerifyGetKey } from "jose";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { AccessError, type RequestAccessConfig, authorizeRequest, requestAccessConfig } from "./http-access.js";
import { VERSION, createServer } from "./mcp.js";
import { intakePage } from "./intake.js";
import { type Stores, papersFeed, papersStatus } from "./papers.js";

/**
 * Streamable HTTP at /mcp (stateless: a fresh server per request, JSON responses), on holdings-mcp's pattern.
 * Through Cloudflare every request needs a verified Access token; direct LAN requests don't.
 *   GET /health                 version, counts, errors, and what the last deploy installed
 *   GET /api/holdings/papers    LAN only: holdings-mcp's feed of papers with text, with an ETag
 *   POST /api/refresh           LAN only: sync and index now (after filing a paper through zotero-mcp)
 *   GET /intake                 the intake worklist as a page (read only)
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
    errors: [status.zotero.error, status.last_index.error].filter(Boolean), deployed,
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
        if (url.pathname === "/api/refresh") {
          if (req.method !== "POST") return void res.writeHead(405, { ...json, allow: "POST" }).end(JSON.stringify({ error: "POST to refresh." }));
          if (!options.refreshNow) return void res.writeHead(503, json).end(JSON.stringify({ error: "This server doesn't refresh." }));
          await options.refreshNow();
          return void res.writeHead(200, json).end(JSON.stringify(health(s)));
        }
        return void res.writeHead(404, json).end(JSON.stringify({ error: "Not found." }));
      }
      if (url.pathname === "/intake" && (req.method === "GET" || req.method === "HEAD")) {
        const html = await intakePage(s);
        return void res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(req.method === "HEAD" ? undefined : html);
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

export async function serveStdio(s: Stores): Promise<void> {
  await createServer(s).connect(new StdioServerTransport());
}
