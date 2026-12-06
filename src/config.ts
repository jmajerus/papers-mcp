/**
 * Settings, from the environment (on the server, /etc/papers-mcp/env; in development, .env).
 *
 *   PAPERS_DB                 the index, rebuildable from Zotero and the files (data/papers.db)
 *   PAPERS_DATA_DB            what can't be rebuilt: pinned page labels (data/data.db)
 *   PAPERS_FILES              PDFs fetched from WebDAV, one per attachment (data/files)
 *   PAPERS_ZOTERO_API         a Zotero Web API base: holdings-mcp's mirror on the LAN by default, or
 *                             https://api.zotero.org with PAPERS_ZOTERO_API_KEY
 *   PAPERS_ZOTERO_LIBRARY     users/<id> (users/827407)
 *   PAPERS_ZOTERO_API_KEY     only for zotero.org
 *   PAPERS_WEBDAV_URL         the folder holding <key>.zip (http://zotero-webdav.localdomain/zotero/)
 *   PAPERS_WEBDAV_USERNAME    papers (the read-only login)
 *   PAPERS_WEBDAV_PASSWORD
 *   PAPERS_HOLDINGS_URL       holdings-mcp, for CSL JSON (http://holdings-mcp.localdomain:8000)
 *   PAPERS_STAGING_COLLECTION where filed papers go in Zotero (Papers MCP/Staging)
 *   PAPERS_CONTACT_EMAIL      optional: sent to Crossref and OpenAlex as mailto, and enables Unpaywall, which needs one
 *   PAPERS_HOST, PAPERS_PORT  where serve listens (0.0.0.0:8000)
 *   PAPERS_REFRESH_SECONDS    how often serve syncs and indexes (600; 0 for only at start)
 *   ACCESS_TEAM_DOMAIN        Cloudflare Access team, to verify tokens through the tunnel
 */

export interface Config {
  dbPath: string;
  dataDbPath: string;
  filesDir: string;
  zotero: { apiBase: string; library: string; apiKey?: string };
  webdav: { url: string; username: string; password: string } | null;
  holdingsUrl: string | null;
  stagingCollection: string;
  contactEmail?: string;
  host: string;
  port: number;
  refreshSeconds: number;
}

const value = (env: NodeJS.ProcessEnv, name: string): string | undefined => env[name]?.trim() || undefined;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const webdavUrl = value(env, "PAPERS_WEBDAV_URL");
  const username = value(env, "PAPERS_WEBDAV_USERNAME");
  const password = value(env, "PAPERS_WEBDAV_PASSWORD");
  const holdings = value(env, "PAPERS_HOLDINGS_URL") ?? "http://holdings-mcp.localdomain:8000";
  return {
    dbPath: value(env, "PAPERS_DB") ?? "data/papers.db",
    dataDbPath: value(env, "PAPERS_DATA_DB") ?? "data/data.db",
    filesDir: value(env, "PAPERS_FILES") ?? "data/files",
    zotero: {
      apiBase: value(env, "PAPERS_ZOTERO_API") ?? "http://holdings-mcp.localdomain:8000/zotero",
      library: value(env, "PAPERS_ZOTERO_LIBRARY") ?? "users/827407",
      apiKey: value(env, "PAPERS_ZOTERO_API_KEY"),
    },
    webdav: webdavUrl && username && password ? { url: webdavUrl.replace(/\/?$/, "/"), username, password } : null,
    holdingsUrl: holdings.toLowerCase() === "off" ? null : holdings.replace(/\/$/, ""),
    stagingCollection: value(env, "PAPERS_STAGING_COLLECTION") ?? "Papers MCP/Staging",
    contactEmail: value(env, "PAPERS_CONTACT_EMAIL"),
    host: value(env, "PAPERS_HOST") ?? "0.0.0.0",
    port: Number(value(env, "PAPERS_PORT") ?? 8000),
    refreshSeconds: Number(value(env, "PAPERS_REFRESH_SECONDS") ?? 600),
  };
}
