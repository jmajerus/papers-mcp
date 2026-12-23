import { dirname, join } from "node:path";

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
 *   PAPERS_UPLOAD_DIR         the upload-paper folder (/mnt/upload-paper; off); the intake page uploads into it
 *   PAPERS_SELF_URL           this server on the LAN, for zotero-mcp to download uploads from (http://papers-mcp.localdomain:8000)
 *   PAPERS_CORPUS_URL         corpus-mcp, for the Calibre migration's candidates (http://corpus-mcp.localdomain:8000; off)
 *   PAPERS_QUOTE_MCP_URL      quote-mcp, for the Reader's quotes, and told when the papers with text change (http://quote-mcp.localdomain:8000; off)
 *   PAPERS_STAGING_COLLECTION where filed papers go in Zotero (Papers MCP/Staging)
 *   PAPERS_CONTACT_EMAIL      optional: sent to Crossref and OpenAlex as mailto, and enables Unpaywall, which needs one
 *   PAPERS_HOST, PAPERS_PORT  where serve listens (0.0.0.0:8000)
 *   PAPERS_REFRESH_SECONDS    how often serve syncs and indexes (600; 0 for only at start)
 *   ACCESS_TEAM_DOMAIN        Cloudflare Access team, to verify tokens through the tunnel
 *
 * The public catalogue (docs/public-site.md), off unless PAPERS_PUBLIC=catalogue:
 *   PAPERS_PUBLIC             none (the default) or catalogue
 *   PAPERS_PUBLIC_TITLE       the site's name (Papers)
 *   PAPERS_PUBLIC_URL         its public address, given in site.json (https://papers.majerus.us)
 *   PAPERS_PUBLIC_PORT        the listener that serves only the public pages (8001; off for none)
 *   PAPERS_PUBLIC_DB          the snapshot the public pages read (public.db beside data.db)
 *   PAPERS_PUBLIC_HOLDINGS    the public holdings site, linked from each paper (https://holdings.majerus.us)
 *   PAPERS_SITE_LINKS         other public sites to link to, comma-separated
 *   PAPERS_EXCLUDE_TAGS       Zotero tags that keep a paper out of the catalogue, comma-separated (private)
 */

export interface PublicConfig {
  /** none (the default: no public site) or catalogue. */
  level: "none" | "catalogue";
  title: string;
  /** The site's public address, for site.json; empty until it has one. */
  url: string;
  file: string;
  /** The public listener's port; null for none. */
  port: number | null;
  links: string[];
  /** The public holdings site, for a "every copy of this work" link. */
  holdings: string | null;
  excludeTags: string[];
}

export interface Config {
  dbPath: string;
  dataDbPath: string;
  filesDir: string;
  zotero: { apiBase: string; library: string; apiKey?: string };
  webdav: { url: string; username: string; password: string } | null;
  holdingsUrl: string | null;
  /** The upload-paper folder; null when off. papers-mcp only adds files to it, from the intake page. */
  uploadDir: string | null;
  /** This server's own LAN address, which zotero-mcp downloads uploaded PDFs from. */
  selfUrl: string;
  /** corpus-mcp on the LAN, which lists the Calibre records that look like papers; null when off. */
  corpusUrl: string | null;
  /** zotero-mcp's MCP endpoint on the LAN, which the intake page files through; null when off. */
  zoteroMcpUrl: string | null;
  /** quote-mcp on the LAN, where the Reader's quotes are kept; null when off. */
  quoteMcpUrl: string | null;
  stagingCollection: string;
  contactEmail?: string;
  host: string;
  port: number;
  refreshSeconds: number;
  public: PublicConfig;
}

const value = (env: NodeJS.ProcessEnv, name: string): string | undefined => env[name]?.trim() || undefined;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const webdavUrl = value(env, "PAPERS_WEBDAV_URL");
  const username = value(env, "PAPERS_WEBDAV_USERNAME");
  const password = value(env, "PAPERS_WEBDAV_PASSWORD");
  const holdings = value(env, "PAPERS_HOLDINGS_URL") ?? "http://holdings-mcp.localdomain:8000";
  const quoteMcp = value(env, "PAPERS_QUOTE_MCP_URL") ?? "http://quote-mcp.localdomain:8000";
  const corpus = value(env, "PAPERS_CORPUS_URL") ?? "http://corpus-mcp.localdomain:8000";
  const zoteroMcp = value(env, "PAPERS_ZOTERO_MCP_URL") ?? "http://zotero-mcp.localdomain:8000/mcp";
  const uploads = value(env, "PAPERS_UPLOAD_DIR") ?? "/mnt/upload-paper";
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
    quoteMcpUrl: quoteMcp.toLowerCase() === "off" ? null : quoteMcp.replace(/\/+$/, ""),
    corpusUrl: corpus.toLowerCase() === "off" ? null : corpus.replace(/\/+$/, ""),
    zoteroMcpUrl: zoteroMcp.toLowerCase() === "off" ? null : zoteroMcp,
    uploadDir: uploads.toLowerCase() === "off" ? null : uploads,
    selfUrl: (value(env, "PAPERS_SELF_URL") ?? "http://papers-mcp.localdomain:8000").replace(/\/+$/, ""),
    stagingCollection: value(env, "PAPERS_STAGING_COLLECTION") ?? "Papers MCP/Staging",
    contactEmail: value(env, "PAPERS_CONTACT_EMAIL"),
    host: value(env, "PAPERS_HOST") ?? "0.0.0.0",
    port: Number(value(env, "PAPERS_PORT") ?? 8000),
    refreshSeconds: Number(value(env, "PAPERS_REFRESH_SECONDS") ?? 600),
    public: publicConfig(env, value(env, "PAPERS_DATA_DB") ?? "data/data.db"),
  };
}

const list = (v: string | undefined) => (v ?? "").split(",").map((x) => x.trim()).filter(Boolean);

function publicConfig(env: NodeJS.ProcessEnv, dataDb: string): PublicConfig {
  const level = value(env, "PAPERS_PUBLIC") ?? "none";
  if (level !== "none" && level !== "catalogue") throw new Error(`PAPERS_PUBLIC is ${level}; use none or catalogue.`);
  const port = value(env, "PAPERS_PUBLIC_PORT") ?? "8001";
  return {
    level, title: value(env, "PAPERS_PUBLIC_TITLE") ?? "Papers", url: (value(env, "PAPERS_PUBLIC_URL") ?? "").replace(/\/$/, ""),
    file: value(env, "PAPERS_PUBLIC_DB") ?? join(dirname(dataDb), "public.db"),
    port: port.toLowerCase() === "off" ? null : Number(port),
    links: list(value(env, "PAPERS_SITE_LINKS")),
    holdings: value(env, "PAPERS_PUBLIC_HOLDINGS")?.replace(/\/$/, "") ?? null,
    excludeTags: env.PAPERS_EXCLUDE_TAGS === undefined ? ["private"] : list(env.PAPERS_EXCLUDE_TAGS),
  };
}
