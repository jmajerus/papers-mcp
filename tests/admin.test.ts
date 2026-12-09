import type http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { openData, openIndex } from "../src/db.js";
import type { Stores } from "../src/papers.js";
import { refresh, startRefresh } from "../src/refresh.js";
import { serveHttp } from "../src/server.js";
import { adminPapers } from "../src/web/admin.js";
import { adminChanges, adminSyncLog } from "../src/web/history.js";
import { adminCitekeys, adminCollections, adminHealth, adminJournals } from "../src/web/library.js";
import { adminQuotes } from "../src/web/quotes.js";
import { publicFlags } from "../src/quoteMcp.js";
import { createServer } from "node:http";

/** The admin's tabs: journals, collections, citekeys, library health, quotes, changes, the sync log, and about. */

let s: Stores;
const c = { publicLevel: "none" };
const servers: http.Server[] = [];
const today = new Date().toISOString();

function putItem(key: string, d: Record<string, unknown>, pdf?: { status?: string; labels?: string; sha?: string; filename?: string }) {
  const data = { key, itemType: "journalArticle", dateAdded: today, dateModified: today, ...d };
  s.db.prepare(`INSERT INTO items (key, version, item_type, title, creators, year, venue, doi, citekey, data) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(key, data.itemType, d.title, JSON.stringify(d.creators ?? [{ name: "Doe, Ann" }]), d.year ?? null, d.venue ?? null, d.DOI ?? null, d.citekey ?? null, JSON.stringify(data));
  if (pdf) {
    s.db.prepare("INSERT INTO attachments (key, version, parent_key, content_type, link_mode, filename) VALUES (?, 1, ?, 'application/pdf', 'imported_file', ?)").run(`P${key}`, key, pdf.filename ?? null);
    s.db.prepare("INSERT INTO files (attachment_key, status, page_count, label_source, checked_at, indexed_at, sha256) VALUES (?, ?, 3, ?, ?, ?, ?)")
      .run(`P${key}`, pdf.status ?? "indexed", pdf.labels ?? "pdf", today, (pdf.status ?? "indexed") === "indexed" ? today : null, pdf.sha ?? null);
  }
}

beforeAll(() => {
  s = { db: openIndex(":memory:"), data: openData(":memory:"), config: loadConfig({ PAPERS_QUOTE_MCP_URL: "off", PAPERS_CORPUS_URL: "off", PAPERS_UPLOAD_DIR: "off", PAPERS_HOLDINGS_URL: "off", PAPERS_ZOTERO_MCP_URL: "off" }) };
  putItem("A1", { title: "Work and Meaning", venue: "Journal of Work", year: 2021, DOI: "10.1/a", citekey: "doe2021work", collections: ["C1"] }, { sha: "same", filename: "Doe - 2021 - Work & <Meaning>.pdf" });
  putItem("A2", { title: "Meaning at Work Again", venue: "journal of work ", year: 2019, DOI: "10.1/b", citekey: "doe2019meaning", collections: ["C2"] }, { labels: "file", sha: "same" });
  putItem("A3", { title: "Work and Meaning", venue: "Social Forces", year: 2010, DOI: "10.1/A", citekey: "doe2021work" }, { status: "failed" });
  putItem("A4", { title: "Untitled Notes Without Much", creators: [] });
  s.db.prepare("INSERT INTO collections (key, name, parent_key) VALUES ('C1', 'Work', NULL), ('C2', 'Meaning', 'C1')").run();
  s.data.prepare(`INSERT INTO anchors (quote_id, library, item_key, attachment_key, start_page, start_offset, end_page, end_offset, page_label, prefix, suffix, text, status, created_at, updated_at)
    VALUES (7, 'users/1', 'A1', 'PA1', 1, 0, 1, 10, '348', '', '', 'meaning is made at work', 'verified', ?, ?), (8, 'users/1', 'A2', 'PA2', 0, 0, 0, 5, NULL, '', '', 'gone words', 'orphaned', ?, ?)`).run(today, today, today, today);
  s.data.prepare("INSERT INTO anchor_changes (quote_id, kind, status, at) VALUES (8, 'orphaned', 'orphaned', ?)").run(today);
});

afterAll(async () => {
  for (const server of servers) await new Promise((r) => server.close(r));
});

describe("journals", () => {
  it("counts a journal once whatever its case or spacing, and links to its papers", () => {
    const html = adminJournals(s, c, new URLSearchParams());
    expect(html).toContain(">Journal of Work</a>");
    expect(html).toContain("Also written: journal of work  (1)");
    expect(html).toMatch(/Journal of Work<\/a>.*?<td class="num">2<\/td>/s);
    expect(html).toContain("venue=Journal+of+Work");
  });

  it("filters, sorts, and groups the papers list by journal", () => {
    const filtered = adminPapers(s, c, new URLSearchParams({ show: "all", venue: "JOURNAL OF WORK" }));
    expect(filtered).toContain("doe2021work");
    expect(filtered).toContain("doe2019meaning");
    expect(filtered).not.toContain("Social Forces</td>");
    const grouped = adminPapers(s, c, new URLSearchParams({ show: "all", group: "journal", sort: "year" }));
    expect(grouped.indexOf("Journal of Work</a> <span class=\"count\">2")).toBeGreaterThan(-1);
    expect(grouped.indexOf("doe2021work")).toBeLessThan(grouped.indexOf("doe2019meaning"));
    expect(grouped).toContain("No journal");
    // The heading is the journal's name, not the spelling of whichever row sorts first.
    const byTitle = adminPapers(s, c, new URLSearchParams({ show: "all", group: "journal", sort: "title" }));
    expect(byTitle).toContain("Journal of Work</a> <span class=\"count\">2");
    expect(byTitle).not.toContain("journal of work </a>");
  });
});

describe("the library", () => {
  it("shows collections as a tree with counts", () => {
    const html = adminCollections(s, c);
    expect(html.indexOf(">Work</a>")).toBeLessThan(html.indexOf(">Meaning</a>"));
    expect(html).toContain("padding-left:32px");
  });

  it("lists citekeys two papers share and papers without one", () => {
    const html = adminCitekeys(s, c);
    expect(html).toMatch(/Used by more than one paper <span class="count">1/);
    expect(html).toMatch(/Without a citekey <span class="count">1/);
  });

  it("finds what needs fixing", () => {
    const html = adminHealth(s, c);
    for (const heading of ["Not indexed", "Page labels are file positions", "No year", "No authors", "Same DOI", "Same title", "Same PDF"]) {
      expect(html).toMatch(new RegExp(`${heading}</strong> <span class="count">[1-9]`));
    }
    // Same PDF names each copy by its file name, escaped, never by the file's hash.
    const samePdf = html.slice(html.indexOf("Same PDF</strong>"));
    expect(samePdf).toContain("<td>Doe - 2021 - Work &amp; &lt;Meaning&gt;.pdf</td>");
    expect(samePdf).toContain("<td>(no file name)</td>");
    expect(samePdf).not.toContain(">same<");
  });
});

describe("quotes and history", () => {
  it("shades the quotes quote-mcp's public site shows, says why the others aren't, and filters by it", () => {
    const pub = { site: "quotes" as const, builtAt: "2026-12-09T10:00:00Z", quotes: new Map([[7, { shown: true, held: null }], [8, { shown: false, held: "agent" as const }]]) };
    const html = adminQuotes(s, c, new URLSearchParams(), pub);
    expect(html).toMatch(/<tr class="public"><td><a href="\/admin\/quotes\/7">/);
    expect(html).not.toMatch(/<tr class="public"><td><a href="\/admin\/quotes\/8">/);
    expect(html).toContain("private · saved by an agent");
    expect(html).toContain("1 on quote-mcp's public site (shaded)");
    expect(html).toContain("as of its last build, 2026-12-09");
    const onlyPublic = adminQuotes(s, c, new URLSearchParams({ vis: "public" }), pub);
    expect(onlyPublic).toContain('href="/admin/quotes/7"');
    expect(onlyPublic).not.toContain('href="/admin/quotes/8"');
    // Without quote-mcp's answer nothing is shaded or called public, and the filter isn't offered.
    const none = adminQuotes(s, c, new URLSearchParams({ vis: "public" }), null);
    expect(none).not.toContain('class="public"');
    expect(none).toContain('href="/admin/quotes/8"');
    expect(none).not.toContain('name="vis"');
    expect(none).toContain("quote-mcp didn't say");
    // A site that shows no quotes' words makes none public.
    expect(adminQuotes(s, c, new URLSearchParams(), { ...pub, site: "catalogue" as const })).not.toContain('class="public"');
    expect(adminQuotes(s, c, new URLSearchParams(), { ...pub, site: "none" as const, builtAt: null })).toContain("isn't built yet");
    // Changed since the last build: the built site says one thing, quote-mcp's reason now another.
    const since = { ...pub, quotes: new Map([[7, { shown: true, held: "tagged" as const }], [8, { shown: false, held: null, promoted: true }]]) };
    const changed = adminQuotes(s, c, new URLSearchParams(), since);
    expect(changed).toMatch(/<tr class="public"><td><a href="\/admin\/quotes\/7">/);
    expect(changed).toContain("public · leaves at the next build: tagged private");
    expect(changed).toContain("private · promoted: joins at the next build");
    // Not promoted but no longer held (its private tag taken off, say): it joins at the next build all the same.
    expect(adminQuotes(s, c, new URLSearchParams(), { ...pub, quotes: new Map([[8, { shown: false, held: null }]]) })).toContain("private · joins at the next build");
    const note = adminQuotes(s, c, new URLSearchParams(), { ...pub, quotes: new Map([[8, { shown: false, held: "note" as const }]]) });
    expect(note).toContain("private · a note: the site doesn&#39;t share notes");
    const promoted = adminQuotes(s, c, new URLSearchParams(), { ...pub, quotes: new Map([[7, { shown: true, held: null, promoted: true }]]) });
    expect(promoted).toContain("public · promoted");
  });

  it("asks quote-mcp for the public decision, and gives up quietly without it", async () => {
    let asked: unknown = null;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => { body += d; });
      req.on("end", () => {
        if (req.url !== "/api/papers/public") return void res.writeHead(404).end();
        asked = JSON.parse(body);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ site: "quotes", site_built_at: "2026-12-09T10:00:00Z", quotes: [{ quote_id: 7, shown: true, held: null }, { quote_id: 8, shown: false, held: "tagged" }, { quote_id: 9, shown: true, held: null, promoted: true }, { quote_id: "x" }] }));
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const pub = await publicFlags(base, [7, 8]);
    expect(asked).toEqual({ ids: [7, 8] });
    expect(pub?.site).toBe("quotes");
    expect(pub?.builtAt).toBe("2026-12-09T10:00:00Z");
    expect([...pub!.quotes.entries()]).toEqual([[7, { shown: true, held: null }], [8, { shown: false, held: "tagged" }], [9, { shown: true, held: null, promoted: true }]]);
    // A long list goes in batches (quote-mcp takes at most 50,000 a request), and the answers are merged.
    let batches = 0;
    const many = Array.from({ length: 25_000 }, (_, i) => i + 1);
    const big = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => { body += d; });
      req.on("end", () => {
        batches++;
        const { ids } = JSON.parse(body) as { ids: number[] };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ site: "quotes", site_built_at: null, quotes: ids.map((id) => ({ quote_id: id, shown: id % 2 === 0, held: null })) }));
      });
    });
    servers.push(big);
    await new Promise<void>((r) => big.listen(0, "127.0.0.1", r));
    const merged = await publicFlags(`http://127.0.0.1:${(big.address() as AddressInfo).port}`, many);
    expect(batches).toBe(3);
    expect(merged?.quotes.size).toBe(25_000);
    expect(merged?.quotes.get(24_000)).toEqual({ shown: true, held: null });
    expect(await publicFlags(`${base}/nowhere`, [7])).toBeNull();
    expect(await publicFlags("http://127.0.0.1:9", [7])).toBeNull();
  });

  it("lists quotes, orphaned first, each opening the Reader at its page", () => {
    const html = adminQuotes(s, c, new URLSearchParams());
    expect(html.indexOf('href="/admin/quotes/8"')).toBeLessThan(html.indexOf('href="/admin/quotes/7"'));
    expect(html).toContain("/admin/papers/PA1/read?page=2");
    expect(adminQuotes(s, c, new URLSearchParams({ status: "verified" }))).not.toContain('href="/admin/quotes/8"');
    // The page and section sit under the quote; the section drops the paper's title, which the Paper column shows.
    s.data.prepare(`INSERT INTO anchors (quote_id, library, item_key, attachment_key, start_page, start_offset, end_page, end_offset, page_label, section, prefix, suffix, text, status, created_at, updated_at)
      VALUES (9, 'users/1', 'A1', 'PA1', 2, 0, 2, 10, '349', 'Work and Meaning › Results', '', '', 'meaning again', 'verified', ?, ?)`).run(today, today);
    const withSection = adminQuotes(s, c, new URLSearchParams({ q: "meaning again" }));
    expect(withSection).toMatch(/“meaning again”\s*<div class="note"><a href="\/admin\/papers\/PA1\/read\?page=3">p\. 349<\/a> · Results<\/div>/);
    expect(withSection).not.toContain("Work and Meaning › Results");
    expect(withSection).not.toContain("<th>Page</th>");
    s.data.prepare("DELETE FROM anchors WHERE quote_id = 9").run();
  });

  it("shows what changed, by kind", () => {
    const html = adminChanges(s, c, new URLSearchParams());
    for (const kind of ["Added in Zotero", "PDF indexed", "Quote"]) expect(html).toContain(`<td>${kind}</td>`);
    expect(adminChanges(s, c, new URLSearchParams({ kind: "quote" }))).not.toContain("<td>PDF indexed</td>");
  });

  it("pages through quotes instead of dropping any", () => {
    const add = s.data.prepare(`INSERT INTO anchors (quote_id, library, item_key, attachment_key, start_page, start_offset, end_page, end_offset, prefix, suffix, text, status, created_at, updated_at)
      VALUES (?, 'users/1', 'A1', 'PA1', 0, 0, 0, 5, '', '', 'more words', 'verified', '2026-01-01', '2026-01-01')`);
    for (let id = 100; id < 300; id++) add.run(id);
    const first = adminQuotes(s, c, new URLSearchParams());
    expect(first).toContain("1–200 of 202 shown");
    expect(first).toContain("page=2");
    const second = adminQuotes(s, c, new URLSearchParams({ page: "2" }));
    expect(second).toContain("201–202 of 202 shown");
    s.data.prepare("DELETE FROM anchors WHERE quote_id >= 100").run();
  });

  it("logs each refresh with what started it", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 403 }));
    await refresh({ ...s, config: { ...s.config, zotero: { ...s.config.zotero, apiBase: "http://127.0.0.1:9/zotero" }, webdav: null } }, () => {}, "button");
    const html = adminSyncLog(s, c, new URLSearchParams());
    expect(html).toContain("Sync button");
    expect(html).toContain("bad-text");
    expect(adminSyncLog(s, c, new URLSearchParams({ errors: "1" }))).toContain("Sync button");
    vi.unstubAllGlobals();
  });

  it("counts a later stage's failure as an error, as the filter and the summary both do", async () => {
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 200, headers: { "last-modified-version": "1" } }));
    const before = s.db.prepare("SELECT MAX(id) FROM refresh_runs").pluck().get() as number;
    putItem("A5", { title: "Waiting For Its File", venue: "Social Forces", year: 2020 });
    s.db.prepare("INSERT INTO attachments (key, version, parent_key, content_type, link_mode, md5) VALUES ('PA5', 1, 'A5', 'application/pdf', 'imported_file', 'abc')").run();
    await refresh({ ...s, config: { ...s.config, webdav: null, uploadDir: "/nonexistent/upload-paper" } }, () => {}, "api");
    vi.unstubAllGlobals();
    const run = s.db.prepare("SELECT trigger, error FROM refresh_runs WHERE id > ?").get(before) as { trigger: string; error: string };
    expect(run.trigger).toBe("api");
    expect(run.error).toContain("upload-paper: /nonexistent/upload-paper isn't mounted");
    // The index's own error: a PDF waits, and there's no WebDAV to read it from.
    expect(run.error).toContain("PAPERS_WEBDAV_URL");
    const html = adminSyncLog(s, c, new URLSearchParams());
    const runs = s.db.prepare("SELECT COUNT(*) FROM refresh_runs WHERE error IS NOT NULL OR failed > 0").pluck().get() as number;
    expect(html).toContain(`${runs} with errors`);
  });

  it("runs once more for a request made during a run, under its own trigger", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 403 }));
    const before = s.db.prepare("SELECT MAX(id) FROM refresh_runs").pluck().get() as number;
    const r = startRefresh(s, 0, () => {});
    await Promise.all([r.now("button"), r.now("filing"), r.now("timer")]);
    r.stop();
    vi.unstubAllGlobals();
    expect(s.db.prepare("SELECT trigger FROM refresh_runs WHERE id > ? ORDER BY id").pluck().all(before)).toEqual(["timer", "button"]);
  });
});

describe("every tab", () => {
  it("answers on the LAN", async () => {
    const server = await serveHttp(s, { host: "127.0.0.1", port: 0 });
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (const path of ["/admin", "/admin/papers", "/admin/journals", "/admin/collections", "/admin/upload", "/admin/intake", "/admin/health", "/admin/quotes", "/admin/citekeys", "/admin/changes", "/admin/sync", "/admin/about"]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status, path).toBe(200);
      expect(await res.text(), path).toContain('aria-current="page"');
    }
    const about = await (await fetch(`${base}/admin/about`)).text();
    expect(about).toContain("PAPERS_ZOTERO_MCP_URL");
    expect(about).toContain("Passwords and keys are never shown");
  });

  it("writes citekeys only from its own page, and says why it can't", async () => {
    const server = await serveHttp(s, { host: "127.0.0.1", port: 0 });
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const body = new URLSearchParams([["item", "A4"], ["key:A4", "notes2020"]]);
    expect((await fetch(`${base}/admin/citekeys`, { method: "POST", body, headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    const res = await fetch(`${base}/admin/citekeys`, { method: "POST", body, headers: { "sec-fetch-site": "same-origin" }, redirect: "manual" });
    expect(res.status).toBe(303);
    const page = await (await fetch(new URL(res.headers.get("location")!, base))).text();
    expect(page).toContain("Writing to Zotero from this page is off");
  });
});
