import { mkdtempSync, rmSync } from "node:fs";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { openData, openIndex, setMeta } from "../src/db.js";
import type { Stores } from "../src/papers.js";
import { renderPublic } from "../src/public/site.js";
import { buildSnapshot, fetchSites, sitePath } from "../src/public/snapshot.js";
import { serveHttp, servePublic } from "../src/server.js";
import { adminDashboard, adminPapers } from "../src/web/admin.js";

/** The public catalogue (only bibliographic details, from its own snapshot) and the admin pages. */

const SECRET = "Text of the paper that must never be public";
let dir: string;
let s: Stores;
const servers: http.Server[] = [];

function putItem(key: string, d: Record<string, unknown>, pdf = false) {
  const data = { key, itemType: "journalArticle", ...d };
  s.db.prepare(`INSERT INTO items (key, version, item_type, title, creators, year, venue, doi, citekey, pages, data)
    VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(key, data.itemType, d.title, JSON.stringify(d.creators ?? []), d.year ?? null, d.venue ?? null,
    d.DOI ?? null, d.citekey ?? null, d.pages ?? null, JSON.stringify(data));
  if (pdf) {
    s.db.prepare("INSERT INTO attachments (key, version, parent_key, content_type, link_mode) VALUES (?, 1, ?, 'application/pdf', 'imported_file')").run(`P${key}`, key);
    s.db.prepare("INSERT INTO files (attachment_key, status, page_count, label_source, checked_at) VALUES (?, 'indexed', 1, 'pdf', '2026-12-06')").run(`P${key}`);
    s.db.prepare("INSERT INTO pages (attachment_key, page_index, label, text) VALUES (?, 0, '1', ?)").run(`P${key}`, SECRET);
  }
}

const get = (url: string) => renderPublic(new Database(s.config.public.file, { readonly: true }), new URL(url, "http://x"));

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "papers-pages-"));
  s = {
    db: openIndex(":memory:"), data: openData(":memory:"),
    config: loadConfig({
      PAPERS_PUBLIC: "catalogue", PAPERS_PUBLIC_TITLE: "Test Papers", PAPERS_PUBLIC_URL: "https://papers.example", PAPERS_PUBLIC_DB: join(dir, "public.db"),
      PAPERS_PUBLIC_HOLDINGS: "https://holdings.example",
    }),
  };
  putItem("AAAA1111", {
    title: "Overqualification <and> Work", creators: [{ type: "author", name: "Doe, Ann" }, { type: "editor", name: "Ed, Itor" }], year: 2021,
    venue: "Journal of Work", volume: "12", issue: "3", pages: "347-360", DOI: "10.1000/work.1", citekey: "doe2021overqualification", dateAdded: "2026-01-01T00:00:00Z",
  }, true);
  putItem("BBBB2222", { itemType: "report", title: "A Report", creators: [{ type: "author", name: "Roe, Bo" }], year: 2019, citekey: "roe2019report", dateAdded: "2026-02-01T00:00:00Z" });
  putItem("CCCC3333", { title: "My Private Notes Paper", tags: [{ tag: "Private" }], citekey: "me2020private" });
  buildSnapshot(s, s.config.public, [{
    url: "https://quotes.example", name: "Quotes", kind: "quotes", fetched_at: "2026-12-06",
    keys: { citekeys: { roe2019report: "/works/7" }, zotero_keys: { "users/827407/AAAA1111": "/works/3", constructor: "/x" } },
  }]);
});

afterAll(async () => {
  for (const server of servers) await new Promise((r) => server.close(r));
  rmSync(dir, { recursive: true, force: true });
});

describe("the snapshot", () => {
  it("holds bibliographic details only, without excluded papers", () => {
    const db = new Database(s.config.public.file, { readonly: true });
    const columns = (db.prepare("SELECT name FROM pragma_table_info('papers')").pluck().all() as string[]);
    expect(columns).toEqual(["key", "citekey", "item_type", "title", "authors", "year", "venue", "volume", "issue", "pages", "doi", "added", "sort"]);
    expect(db.prepare("SELECT key FROM papers ORDER BY key").pluck().all()).toEqual(["AAAA1111", "BBBB2222"]);
    expect(db.prepare("SELECT authors FROM papers WHERE key = 'AAAA1111'").pluck().get()).toBe('["Doe, Ann"]');
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all();
    expect(tables).toEqual(["meta", "papers", "sites", "links"]);
    expect(db.prepare("SELECT paper_key, path FROM links ORDER BY paper_key").all()).toEqual([
      { paper_key: "AAAA1111", path: "/works/3" }, { paper_key: "BBBB2222", path: "/works/7" },
    ]);
  });

  it("isn't rewritten when nothing changed", () => {
    const sites = [{ url: "https://quotes.example", name: "Quotes", kind: "quotes", fetched_at: "later", keys: { citekeys: { roe2019report: "/works/7" }, zotero_keys: { "users/827407/AAAA1111": "/works/3", constructor: "/x" } } }];
    expect(buildSnapshot(s, s.config.public, sites).changed).toBe(false);
  });
});

describe("the public pages", () => {
  it("lists, searches, and shows papers, escaped, never with their text", () => {
    const home = get("/")!;
    expect(home.body).toContain("Test Papers");
    expect(home.body).toContain("2 papers");
    expect(home.body).toContain("Overqualification &lt;and&gt; Work");
    const found = get("/papers?q=journal+work")!;
    expect(found.body).toContain("1 matching");
    expect(get("/papers?type=report")!.body).toContain("A Report");
    expect(get("/papers?q=%25")!.body).toContain("0 matching");
    const entry = get("/papers/AAAA1111")!;
    expect(entry.body).toContain("12 (3)");
    expect(entry.body).toContain('href="https://doi.org/10.1000/work.1"');
    expect(entry.body).toContain('href="https://quotes.example/works/3"');
    expect(entry.body).toContain('href="https://holdings.example/?key=zotero:users/827407/AAAA1111"');
    for (const path of ["/", "/papers", "/papers/AAAA1111", "/papers?q=Text", "/site.json", "/api/public/citekeys"]) {
      expect(get(path)!.body).not.toContain(SECRET);
    }
    expect(get("/papers/CCCC3333")!.status).toBe(404);
    expect(get("/admin")).toBeNull();
  });

  it("describes itself for other sites", () => {
    expect(JSON.parse(get("/site.json")!.body)).toEqual({ version: 1, name: "Test Papers", kind: "papers", url: "https://papers.example", level: "catalogue", citekeys: "/api/public/citekeys" });
    expect(JSON.parse(get("/api/public/citekeys")!.body)).toEqual({
      citekeys: { doe2021overqualification: "/papers/AAAA1111", roe2019report: "/papers/BBBB2222" },
      zotero_keys: { "users/827407/AAAA1111": "/papers/AAAA1111", "users/827407/BBBB2222": "/papers/BBBB2222" },
    });
  });
});

describe("linked sites", () => {
  it("stays on each site's origin and keeps the last links when a site fails", async () => {
    vi.stubGlobal("fetch", async (input: URL) => {
      const url = new URL(String(input));
      if (url.host === "evil.example") return new Response(null, { status: 302, headers: { location: "http://10.0.0.1/site.json" } });
      if (url.host === "quotes.example") return new Response("down", { status: 503 });
      if (url.pathname === "/site.json") return Response.json({ version: 1, name: "Corpus", kind: "library", citekeys: "/api/public/citekeys" });
      return Response.json({ citekeys: { a: "/books/1", b: "//elsewhere/x", c: "/\\evil.example/x", d: "/\tx" }, zotero_keys: {} });
    });
    try {
      const r = await fetchSites(["https://evil.example", "https://quotes.example", "https://corpus.example/"], s.config.public.file);
      expect(r.errors).toEqual([expect.stringContaining("leads off the site"), expect.stringContaining("HTTP 503")]);
      expect(r.sites.map((x) => x.name)).toEqual(["Quotes", "Corpus"]);
      expect(r.sites[1].keys.citekeys).toEqual({ a: "/books/1" });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("site paths", () => {
  it("are paths on the site itself", () => {
    expect(sitePath("/works/3")).toBe(true);
    for (const p of ["//evil.example/x", "/\\evil.example/x", "\\\\evil.example", "https://evil.example/", "/\t/evil.example", "works/3", 7]) expect(sitePath(p)).toBe(false);
  });

  it("are checked again when a page links them", () => {
    const db = new Database(s.config.public.file);
    db.prepare("UPDATE links SET path = '/\\evil.example/x' WHERE paper_key = 'AAAA1111'").run();
    db.close();
    const body = get("/papers/AAAA1111")!.body;
    expect(body).not.toContain("evil.example");
  });
});

describe("the admin pages", () => {
  it("show the dashboard and the papers", async () => {
    const c = { publicLevel: "catalogue", publicPapers: 2, publicBuiltAt: null, publicUrl: "https://papers.example" };
    const dash = await adminDashboard(s, c);
    expect(dash).toContain("Public catalogue");
    expect(dash).toContain("https://papers.example");
    const list = adminPapers(s, c, new URLSearchParams("show=all"));
    expect(list).toContain("doe2021overqualification");
    expect(list).toContain("me2020private");
    expect(adminPapers(s, c, new URLSearchParams("show=no_pdf"))).not.toContain("doe2021overqualification");
    setMeta(s.db, "public_error", "2026-12-06 disk full");
    expect(await adminDashboard(s, c)).toContain("disk full");
    setMeta(s.db, "public_error", null);
  });
});

describe("the listeners", () => {
  const listen = async (server: Promise<http.Server>) => {
    const started = await server;
    servers.push(started);
    return `http://127.0.0.1:${(started.address() as AddressInfo).port}`;
  };
  const tunnel = { "cf-ray": "1" };

  it("serve the catalogue at / on the main port, open through the tunnel, with everything else behind sign-in", async () => {
    const base = await listen(serveHttp(s, { host: "127.0.0.1", port: 0 }));
    const lan = await fetch(`${base}/`);
    expect(lan.status).toBe(200);
    const lanHtml = await lan.text();
    expect(lanHtml).toContain("Preview of the public catalogue");
    expect(lanHtml).toContain('href="/admin"');
    expect(lan.headers.get("cache-control")).toBe("no-store");

    const anon = await fetch(`${base}/`, { headers: tunnel });
    expect(anon.status).toBe(200);
    expect(anon.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(anon.headers.get("cache-control")).toBe("public, max-age=300");
    const anonHtml = await anon.text();
    expect(anonHtml).not.toContain("Preview");
    expect(anonHtml).not.toContain("/admin");
    expect((await fetch(`${base}/`, { headers: { ...tunnel, "if-none-match": anon.headers.get("etag")! } })).status).toBe(304);
    for (const path of ["/papers", "/papers/AAAA1111", "/site.json", "/api/public/citekeys", "/favicon.svg"]) {
      expect((await fetch(`${base}${path}`, { headers: tunnel })).status, path).toBe(200);
    }
    expect((await fetch(`${base}/papers/CCCC3333`, { headers: tunnel })).status).toBe(404);
    expect((await fetch(`${base}/papers`, { method: "POST", headers: tunnel })).status).toBe(405);
    for (const path of ["/admin", "/admin/papers", "/admin/intake", "/intake", "/mcp", "/health", "/api/holdings/papers", "/api/refresh", "/nothing"]) {
      expect((await fetch(`${base}${path}`, { headers: tunnel, redirect: "manual" })).status, path).toBe(401);
    }
    // A token that's sent must verify, even for a public page.
    expect((await fetch(`${base}/`, { headers: { ...tunnel, "cf-access-jwt-assertion": "forged" } })).status).not.toBe(200);

    expect((await fetch(`${base}/intake`, { redirect: "manual" })).headers.get("location")).toBe("/admin/intake");
    const admin = await fetch(`${base}/admin/papers?show=all`);
    expect(admin.status).toBe(200);
    expect(await admin.text()).toContain("me2020private");
  });

  it("keep / for the admin when the catalogue is off, and nothing open through the tunnel", async () => {
    const off: Stores = { ...s, config: loadConfig({}) };
    expect(off.config.public.port).toBeNull();
    const base = await listen(serveHttp(off, { host: "127.0.0.1", port: 0 }));
    expect((await fetch(`${base}/`, { redirect: "manual" })).headers.get("location")).toBe("/admin");
    for (const path of ["/", "/papers", "/site.json", "/api/public/citekeys"]) {
      expect((await fetch(`${base}${path}`, { headers: tunnel, redirect: "manual" })).status, path).toBe(401);
    }
  });

  it("serve the catalogue alone on the optional public port", async () => {
    const base = await listen(servePublic(s, "127.0.0.1", 0));
    const home = await fetch(`${base}/`);
    expect(home.status).toBe(200);
    expect(await home.text()).not.toContain("Preview");
    for (const path of ["/admin", "/mcp", "/health", "/api/holdings/papers", "/admin/intake"]) expect((await fetch(`${base}${path}`)).status).toBe(404);
    expect((await fetch(`${base}/papers`, { method: "POST" })).status).toBe(405);
  });
});
