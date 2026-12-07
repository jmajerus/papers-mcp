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
import { refreshMirror } from "../src/refresh.js";
import { serveHttp, servePublic } from "../src/server.js";
import { adminDashboard, adminPapers } from "../src/web/admin.js";
import { READER_CSP, adminPaper, readerPage, readerPages } from "../src/web/reading.js";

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
      PAPERS_PUBLIC_HOLDINGS: "https://holdings.example", PAPERS_QUOTE_MCP_URL: "off",
    }),
  };
  putItem("AAAA1111", {
    title: "Overqualification <and> Work", creators: [{ type: "author", name: "Doe, Ann" }, { type: "editor", name: "Ed, Itor" }], year: 2021,
    venue: "Journal of Work", volume: "12", issue: "3", pages: "347-360", DOI: "10.1000/work.1", citekey: "doe2021overqualification", dateAdded: "2026-01-01T00:00:00Z",
    collections: ["COLL0002"], abstractNote: "<jats:p>First <jats:italic>part</jats:italic> &amp; more.</jats:p><jats:p>Second <script>x</script></jats:p>",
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

describe("reading", () => {
  const c = { publicLevel: "catalogue", who: "LAN" };
  beforeAll(() => {
    s.db.prepare("INSERT INTO collections (key, name, parent_key) VALUES ('COLL0001', 'Work', NULL), ('COLL0002', 'Skills', 'COLL0001')").run();
    s.db.prepare("INSERT INTO outline (attachment_key, ord, level, title, path, start_page) VALUES ('PAAAA1111', 0, 0, 'Results', 'Results', 0), ('PAAAA1111', 1, 0, 'Nowhere', 'Nowhere', NULL)").run();
  });

  it("list papers with collection, year, and venue filters, linking to each paper and the Reader", () => {
    const all = adminPapers(s, c, new URLSearchParams("show=all"));
    expect(all).toContain('<option value="COLL0002">Work › Skills (1)</option>');
    expect(all).toContain('<option value="2019">2019</option>');
    expect(all).toContain("Journal of Work (1)");
    expect(all).toContain('href="/admin/papers/AAAA1111"');
    expect(all).toContain('href="/admin/papers/PAAAA1111/read"');
    const inCollection = adminPapers(s, c, new URLSearchParams("show=all&collection=COLL0002"));
    expect(inCollection).toContain("doe2021overqualification");
    expect(inCollection).not.toContain("roe2019report");
    expect(inCollection).toContain('<option value="COLL0002" selected>');
    const byYear = adminPapers(s, c, new URLSearchParams("show=all&year=2019"));
    expect(byYear).toContain("roe2019report");
    expect(byYear).not.toContain("doe2021overqualification");
    const byVenue = adminPapers(s, c, new URLSearchParams("show=all&venue=Journal+of+Work"));
    expect(byVenue).toContain("doe2021overqualification");
    expect(byVenue).not.toContain("roe2019report");
  });

  it("show a paper with its collections and PDFs, and links to both readers", () => {
    const html = adminPaper(s, c, "doe2021overqualification")!;
    expect(html).toContain("Overqualification &lt;and&gt; Work");
    expect(html).toContain("Work › Skills");
    expect(html).toContain('href="/admin/papers/PAAAA1111/read"');
    expect(html).toContain('href="zotero://select/library/items/AAAA1111"');
    expect(html).toContain('href="zotero://open-pdf/library/items/PAAAA1111"');
    expect(html).toContain('<h2>Abstract</h2><div class="abstract"><p>First part &amp; more.</p><p>Second x</p></div>');
    expect(adminPaper(s, c, "BBBB2222")).toContain("No stored PDF");
    expect(adminPaper(s, c, "BBBB2222")).not.toContain("Abstract");
    expect(adminPaper(s, c, "NOPE0000")).toBeNull();
  });

  it("open the Reader on a PDF, from a paper's key too, and serve its pages", async () => {
    const page = readerPage(s, c, "PAAAA1111");
    expect("html" in page && page.html).toContain('id="rd-pages"');
    expect("html" in page && page.html).toContain("<script>");
    expect(readerPage(s, c, "AAAA1111")).toEqual({ redirect: "/admin/papers/PAAAA1111/read" });
    expect(readerPage(s, c, "BBBB2222")).toHaveProperty("missing");
    expect(READER_CSP).toMatch(/script-src 'sha256-[A-Za-z0-9+/=]+'; connect-src 'self'/);

    const pages = (await readerPages(s, "PAAAA1111", new URLSearchParams("start=1&count=4")))!;
    expect(pages).toMatchObject({ title: "Overqualification <and> Work", authors: ["Doe, Ann"], page_count: 1, page_kind: "page", start: 1, end: 1, quotes: [],
      quotes_error: expect.stringContaining("PAPERS_QUOTE_MCP_URL") });
    expect(pages.pages).toEqual([{ page: 1, label: "1", section: null, text: SECRET }]);
    expect(pages.outline).toEqual([{ level: 0, title: "Results", page: 1 }]);
    expect((await readerPages(s, "PAAAA1111", new URLSearchParams("start=99")))!.start).toBe(1);
    expect(await readerPages(s, "AAAA1111", new URLSearchParams())).toBeNull();
  });

  it("serve them on the main port, with the Reader's script allowed by hash and nothing through the tunnel without sign-in", async () => {
    const main = await serveHttp(s, { host: "127.0.0.1", port: 0 });
    servers.push(main);
    const base = `http://127.0.0.1:${(main.address() as AddressInfo).port}`;
    const read = await fetch(`${base}/admin/papers/PAAAA1111/read`);
    expect(read.status).toBe(200);
    expect(read.headers.get("content-security-policy")).toBe(READER_CSP);
    expect((await fetch(`${base}/admin/papers/AAAA1111`)).headers.get("content-security-policy")).not.toContain("script-src");
    const pages = await fetch(`${base}/admin/papers/PAAAA1111/pages?start=1`);
    expect(pages.headers.get("content-type")).toBe("application/json");
    expect((await pages.json()).pages[0].text).toBe(SECRET);
    expect((await fetch(`${base}/admin/papers/AAAA1111/read`, { redirect: "manual" })).headers.get("location")).toBe("/admin/papers/PAAAA1111/read");
    expect((await fetch(`${base}/admin/papers/NOPE0000`)).status).toBe(404);
    expect((await fetch(`${base}/admin/papers/BBBB2222/read`)).status).toBe(404);
    for (const path of ["/admin/papers/AAAA1111", "/admin/papers/PAAAA1111/read", "/admin/papers/PAAAA1111/pages"]) {
      expect((await fetch(`${base}${path}`, { headers: { "cf-ray": "1" } })).status).toBe(401);
    }
  });
});

describe("sync now", () => {
  it("syncs from the dashboard's button, and refuses other sites and the tunnel without sign-in", async () => {
    const refreshNow = vi.fn(async () => {});
    const direct: Stores = { ...s, config: { ...s.config, zotero: { ...s.config.zotero, apiBase: "https://api.zotero.org" } } };
    const main = await serveHttp(direct, { host: "127.0.0.1", port: 0, refreshNow });
    servers.push(main);
    const base = `http://127.0.0.1:${(main.address() as AddressInfo).port}`;
    expect(await (await fetch(`${base}/admin`)).text()).toContain('<form class="filters" method="post" action="/admin/refresh">');
    const post = (headers: Record<string, string>) => fetch(`${base}/admin/refresh`, { method: "POST", headers, redirect: "manual" });
    const ok = await post({ "sec-fetch-site": "same-origin" });
    expect(ok.status).toBe(303);
    expect(ok.headers.get("location")).toBe("/admin?synced=1");
    expect(refreshNow).toHaveBeenCalledTimes(1);
    expect((await post({ origin: base })).status).toBe(303);
    expect((await post({ "sec-fetch-site": "cross-site", origin: "https://evil.example" })).status).toBe(403);
    expect((await post({ origin: "https://evil.example" })).status).toBe(403);
    expect((await post({})).status).toBe(403);
    expect((await post({ "cf-ray": "1", "sec-fetch-site": "same-origin" })).status).toBe(401);
    expect((await fetch(`${base}/admin/refresh`)).status).toBe(405);
    expect(refreshNow).toHaveBeenCalledTimes(2);
    expect(await adminDashboard(s, { publicLevel: "none" }, "mirror_failed")).toContain("mirror couldn");
  });

  it("asks holdings-mcp's mirror to refresh first, only when it's the API in use", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => { calls.push(`${init?.method} ${url}`); return new Response("{}"); }));
    try {
      expect(await refreshMirror("http://holdings-mcp.localdomain:8000/zotero/")).toBeNull();
      expect(await refreshMirror("https://api.zotero.org")).toBeNull();
      expect(calls).toEqual(["POST http://holdings-mcp.localdomain:8000/api/refresh"]);
      vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 404 })));
      expect(await refreshMirror("http://holdings-mcp.localdomain:8000/zotero")).toContain("answered 404");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("the listeners", () => {
  it("serve the catalogue alone on the public port, and the admin on the main port", async () => {
    const pub = await servePublic(s, "127.0.0.1", 0);
    servers.push(pub);
    const publicBase = `http://127.0.0.1:${(pub.address() as AddressInfo).port}`;
    const home = await fetch(`${publicBase}/`);
    expect(home.status).toBe(200);
    expect(home.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect((await fetch(`${publicBase}/`, { headers: { "if-none-match": home.headers.get("etag")! } })).status).toBe(304);
    for (const path of ["/admin", "/mcp", "/health", "/api/holdings/papers", "/admin/intake"]) expect((await fetch(`${publicBase}${path}`)).status).toBe(404);
    expect((await fetch(`${publicBase}/papers`, { method: "POST" })).status).toBe(405);

    const main = await serveHttp(s, { host: "127.0.0.1", port: 0 });
    servers.push(main);
    const mainBase = `http://127.0.0.1:${(main.address() as AddressInfo).port}`;
    const root = await fetch(`${mainBase}/`, { redirect: "manual" });
    expect(root.headers.get("location")).toBe("/admin");
    expect((await fetch(`${mainBase}/intake`, { redirect: "manual" })).headers.get("location")).toBe("/admin/intake");
    const admin = await fetch(`${mainBase}/admin/papers?show=all`);
    expect(admin.status).toBe(200);
    expect(await admin.text()).toContain("me2020private");
    const tunnel = await fetch(`${mainBase}/admin`, { headers: { "cf-ray": "1" } });
    expect(tunnel.status).toBe(401);
  });
});
