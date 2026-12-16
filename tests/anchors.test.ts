import { mkdtempSync, rmSync } from "node:fs";
import type http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { AddressInfo } from "node:net";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { type Anchor, anchorChanges, deleteAnchor, itemsFeed, reanchorAnchors, storeAnchor, verifyPassage } from "../src/anchors.js";
import { loadConfig } from "../src/config.js";
import { openData, openIndex } from "../src/db.js";
import type { Stores } from "../src/papers.js";
import { savedBy, serveHttp } from "../src/server.js";

/** quote-mcp's verify, anchors, change feed, and items feed (src/anchors.ts). */

const LIB = "users/827407";
const P1 = "The first page says little. Work has changed as people move between occupations and institutions over time, and the meaning of work with it.";
const P2 = "Te second page lost a ligature: it was diferent afer all. A closing remark ends the paper.";
let s: Stores;
const servers: http.Server[] = [];

function putPaper(key: string, citekey: string | null, pages: string[], opts: { sha?: string; labels?: string[]; attachment?: string } = {}) {
  if (!s.db.prepare("SELECT 1 FROM items WHERE key = ?").get(key)) {
    s.db.prepare("INSERT INTO items (key, version, item_type, title, citekey, data) VALUES (?, 1, 'journalArticle', ?, ?, '{}')").run(key, `Title ${key}`, citekey);
  }
  const att = opts.attachment ?? `P${key}`;
  s.db.prepare("INSERT OR REPLACE INTO attachments (key, version, parent_key, content_type, link_mode, date_added) VALUES (?, 1, ?, 'application/pdf', 'imported_file', ?)")
    .run(att, key, att);
  s.db.prepare(`INSERT OR REPLACE INTO files (attachment_key, status, page_count, label_source, checked_at, indexed_at, sha256)
    VALUES (?, 'indexed', ?, 'pdf', '2026-12-06', '2026-12-06', ?)`).run(att, pages.length, opts.sha ?? "sha-1");
  setPages(att, pages, opts.labels);
}

function setPages(att: string, pages: string[], labels?: string[]) {
  s.db.prepare("DELETE FROM pages WHERE attachment_key = ?").run(att);
  s.db.prepare("DELETE FROM passages WHERE attachment_key = ?").run(att);
  pages.forEach((text, i) => {
    s.db.prepare("INSERT INTO pages (attachment_key, page_index, label, section, text) VALUES (?, ?, ?, ?, ?)").run(att, i, labels?.[i] ?? String(i + 101), "Results", text);
    s.db.prepare("INSERT INTO passages (text, attachment_key, page_index) VALUES (?, ?, ?)").run(text, att, i);
  });
}

beforeEach(() => {
  s = { db: openIndex(":memory:"), data: openData(":memory:"), config: loadConfig({ PAPERS_ZOTERO_LIBRARY: LIB }) };
  putPaper("AAAA1111", "doe2021work", [P1, P2]);
  putPaper("BBBB2222", "twin2020", ["Other words entirely, about something else."]);
  putPaper("CCCC3333", "twin2020", ["Yet more words."]);
  s.db.prepare("INSERT INTO items (key, version, item_type, title, citekey, data) VALUES ('DDDD4444', 1, 'report', 'No PDF', 'nopdf2019', '{}')").run();
});

afterAll(async () => {
  for (const server of servers) await new Promise((r) => server.close(r));
});

const verify = (body: unknown) => verifyPassage(s, body) as { status: number; body: Record<string, unknown> };
const anchorOf = (item = "doe2021work", text = "people move between occupations and institutions") => verify({ item, text }).body.anchor as Anchor;

describe("verify", () => {
  it("finds a passage by citekey, item key, or zotero key, with an anchor naming the item and its file", () => {
    for (const item of ["doe2021work", "@doe2021work", "AAAA1111", `zotero:${LIB}/AAAA1111`]) {
      const v = verify({ item, text: "people move between occupations and institutions", file_page: 1 });
      expect(v.status).toBe(200);
      expect(v.body).toMatchObject({
        match: true, exact: true, file_page: 1, end_file_page: 1, page_label: "101", locator: "p. 101", section: "Results", attachment: "PAAAA1111",
        item: { library: LIB, key: "AAAA1111", title: "Title AAAA1111", citekey: "doe2021work" },
      });
      expect(v.body.anchor).toMatchObject({
        zotero: { library: LIB, key: "AAAA1111" }, attachment: "PAAAA1111", sha256: "sha-1", start_page: 0, end_page: 0,
        text: "people move between occupations and institutions", prefix: expect.stringContaining("Work has changed as"), suffix: expect.stringContaining(" over time"),
      });
    }
  });

  it("finds it without a page hint, across a page break, and loosely", () => {
    expect(verify({ item: "doe2021work", text: "A closing remark" }).body).toMatchObject({ match: true, file_page: 2, page_label: "102" });
    const across = verify({ item: "doe2021work", text: "the meaning of work with it. Te second page" });
    expect(across.body).toMatchObject({ match: true, file_page: 1, end_file_page: 2, locator: "p. 101–102" });
    expect(verify({ item: "doe2021work", text: "PEOPLE  move between\nOccupations" }).body).toMatchObject({ match: true, exact: false });
    // Only short words, and no page hint.
    expect(verify({ item: "doe2021work", text: "it was" }).body).toMatchObject({ match: true, file_page: 2 });
  });

  it("puts back letters the PDF lost to ligatures", () => {
    const v = verify({ item: "doe2021work", text: "it was different after all" });
    expect(v.body).toMatchObject({ match: true, text: "it was different after all", restored: { kind: "dropped-ligatures", stored_text: "it was diferent afer all" } });
    expect((v.body.anchor as Anchor).reading).toBe("it was different after all");
  });

  it("answers no-item, ambiguous, no-text, and no match with the closest passages", () => {
    expect(verify({ item: "zotero:groups/1/AAAA1111", text: "people" })).toEqual({ status: 404, body: { error: "no-item" } });
    expect(verify({ item: "nobody2000", text: "people" })).toEqual({ status: 404, body: { error: "no-item" } });
    const twins = verify({ item: "twin2020", text: "words" });
    expect(twins.status).toBe(409);
    expect(twins.body).toMatchObject({ error: "ambiguous", items: [{ key: "BBBB2222" }, { key: "CCCC3333" }] });
    expect(verify({ item: "nopdf2019", text: "words" })).toMatchObject({ status: 404, body: { error: "no-text", item: { key: "DDDD4444" } } });
    const miss = verify({ item: "doe2021work", text: "institutions reward people who never move" });
    expect(miss.body).toMatchObject({ match: false, item: { key: "AAAA1111" } });
    expect((miss.body.closest as { file_page: number; snippet: string }[])[0]).toMatchObject({ attachment: "PAAAA1111", file_page: 1, page_label: "101", locator: "p. 101" });
    expect(verify({ item: "doe2021work", text: "" }).status).toBe(400);
    expect(verify({ item: "doe2021work", text: "x", file_page: 0 }).status).toBe(400);
  });
});

describe("anchors", () => {
  it("stores, keeps, replaces, and deletes an anchor, numbering each change", () => {
    const anchor = anchorOf();
    expect(storeAnchor(s, { quote_id: 7, anchor })).toMatchObject({ status: 201, body: { quote_id: 7, status: "verified", anchor } });
    expect(storeAnchor(s, { quote_id: 7, anchor }).status).toBe(200);
    const other = anchorOf("doe2021work", "A closing remark");
    expect(storeAnchor(s, { quote_id: 7, anchor: other })).toMatchObject({ status: 200, body: { replaced: true } });
    expect(deleteAnchor(s, 7)).toEqual({ status: 204 });
    expect(deleteAnchor(s, 7)).toEqual({ status: 404, body: { error: "no-anchor" } });
    const feed = anchorChanges(s, null).body as { log: string; changes: { seq: number; quote_id: number; kind: string; anchor: Anchor | null }[]; last: number };
    expect(feed.changes.map((c) => c.kind)).toEqual(["stored", "replaced", "deleted"]);
    expect(feed.changes[1].anchor?.text).toBe("A closing remark");
    expect(feed.last).toBe(3);
    expect((anchorChanges(s, "2").body as typeof feed).changes.map((c) => c.seq)).toEqual([3]);
    expect((anchorChanges(s, "3").body as typeof feed)).toMatchObject({ changes: [], last: 3, log: feed.log });
    expect(anchorChanges(s, "x").status).toBe(400);
  });

  it("keeps the ligature reading, and refuses one that isn't the text restored", () => {
    const anchor = anchorOf("doe2021work", "it was different after all");
    expect(storeAnchor(s, { quote_id: 1, anchor })).toMatchObject({ status: 201, body: { anchor: { reading: "it was different after all" } } });
    expect(storeAnchor(s, { quote_id: 2, anchor: { ...anchor, reading: "something else" } }).status).toBe(400);
  });

  it("answers stale-anchor for another file or other words, and no-item for another library", () => {
    const anchor = anchorOf();
    expect(storeAnchor(s, { quote_id: 1, anchor: { ...anchor, sha256: "sha-0" } })).toEqual({ status: 409, body: { error: "stale-anchor" } });
    expect(storeAnchor(s, { quote_id: 1, anchor: { ...anchor, text: "people move" } })).toEqual({ status: 409, body: { error: "stale-anchor" } });
    expect(storeAnchor(s, { quote_id: 1, anchor: { ...anchor, start_offset: anchor.start_offset + 1 } }).status).toBe(409);
    expect(storeAnchor(s, { quote_id: 1, anchor: { ...anchor, attachment: "PGONE" } }).status).toBe(409);
    expect(storeAnchor(s, { quote_id: 1, anchor: { ...anchor, zotero: { library: "groups/1", key: "AAAA1111" } } })).toEqual({ status: 404, body: { error: "no-item" } });
    expect(storeAnchor(s, { quote_id: 0, anchor }).status).toBe(400);
    expect(storeAnchor(s, { quote_id: 1, anchor: { text: "x" } }).status).toBe(400);
  });
});

describe("label_source", () => {
  it("sends where the labels come from, and no printed page for file positions", () => {
    expect(verify({ item: "doe2021work", text: "A closing remark" }).body).toMatchObject({ label_source: "pdf", page_label: "102", anchor: { label_source: "pdf", page_label: "102" } });
    s.db.prepare("UPDATE files SET label_source = 'file' WHERE attachment_key = 'PAAAA1111'").run();
    expect(verify({ item: "doe2021work", text: "A closing remark" }).body).toMatchObject({
      file_page: 2, page_label: null, end_page_label: null, locator: null, label_source: "file",
      anchor: { page_label: null, end_page_label: null, label_source: "file" },
    });
    const miss = verify({ item: "doe2021work", text: "A closing remark that is not in the paper anywhere" });
    expect((miss.body.closest as Record<string, unknown>[])[0]).toMatchObject({ page_label: null, locator: null, label_source: "file" });
  });

  it("adds label_source and unpaginated to a schema 4 data.db", () => {
    const dir = mkdtempSync(join(tmpdir(), "papers-data-"));
    const old = new Database(join(dir, "data.db"));
    old.exec(`CREATE TABLE label_pins (attachment_key TEXT PRIMARY KEY, md5 TEXT, ranges TEXT NOT NULL, pinned_by TEXT, pinned_at TEXT NOT NULL);
      INSERT INTO label_pins VALUES ('PX', NULL, '[{"file_page":1,"page_label":"3"}]', NULL, '2026-01-01');
      CREATE TABLE anchors (quote_id INTEGER PRIMARY KEY, library TEXT NOT NULL, item_key TEXT NOT NULL, attachment_key TEXT NOT NULL, sha256 TEXT,
        start_page INTEGER NOT NULL, start_offset INTEGER NOT NULL, end_page INTEGER NOT NULL, end_offset INTEGER NOT NULL,
        page_label TEXT, end_page_label TEXT, section TEXT, prefix TEXT NOT NULL, suffix TEXT NOT NULL, text TEXT NOT NULL, reading TEXT,
        status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      PRAGMA user_version = 4;`);
    old.close();
    const data = openData(join(dir, "data.db"));
    expect(data.prepare("SELECT unpaginated FROM label_pins").pluck().get()).toBe(0);
    expect(data.prepare("SELECT name FROM pragma_table_info('anchors')").pluck().all()).toContain("label_source");
    expect(data.pragma("user_version", { simple: true })).toBe(5);
    data.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("reanchors when a file's label source changes, and when an older anchor has none", () => {
    storeAnchor(s, { quote_id: 1, anchor: anchorOf() });
    s.data.prepare("UPDATE anchors SET label_source = NULL").run();
    expect(reanchorAnchors(s.db, s.data)).toMatchObject({ reanchored: 1 });
    expect(s.data.prepare("SELECT label_source FROM anchors").pluck().get()).toBe("pdf");
    s.db.prepare("UPDATE files SET label_source = 'unpaginated' WHERE attachment_key = 'PAAAA1111'").run();
    s.db.prepare("UPDATE pages SET label = NULL WHERE attachment_key = 'PAAAA1111'").run();
    expect(reanchorAnchors(s.db, s.data)).toMatchObject({ reanchored: 1 });
    const changes = (anchorChanges(s, null).body as { changes: { kind: string; anchor: Anchor }[] }).changes;
    expect(changes.at(-1)).toMatchObject({ kind: "reanchored", anchor: { page_label: null, end_page_label: null, label_source: "unpaginated" } });
  });
});

describe("orphaned anchors and label_source", () => {
  it("backfills an orphaned anchor's label_source and drops file-position labels, quietly", () => {
    storeAnchor(s, { quote_id: 1, anchor: anchorOf() });
    putPaper("AAAA1111", "doe2021work", ["Rewritten entirely."], { sha: "sha-3" });
    expect(reanchorAnchors(s.db, s.data)).toMatchObject({ orphaned: 1 });
    // As data schema 4 left it: no label_source, and a file position stored as its page.
    s.data.prepare("UPDATE anchors SET label_source = NULL, page_label = '1', end_page_label = '1'").run();
    s.db.prepare("UPDATE files SET label_source = 'file' WHERE attachment_key = 'PAAAA1111'").run();
    const seq = () => (anchorChanges(s, null).body as { last: number }).last;
    const before = seq();
    expect(reanchorAnchors(s.db, s.data)).toEqual({ reanchored: 0, orphaned: 0, found: 0 });
    expect(s.data.prepare("SELECT status, label_source, page_label, end_page_label FROM anchors WHERE quote_id = 1").get())
      .toEqual({ status: "orphaned", label_source: "file", page_label: null, end_page_label: null });
    expect(seq()).toBe(before);

    // Printed numbering is kept; only the source is filled in.
    s.data.prepare("UPDATE anchors SET label_source = NULL, page_label = '101', end_page_label = '101'").run();
    s.db.prepare("UPDATE files SET label_source = 'pdf' WHERE attachment_key = 'PAAAA1111'").run();
    reanchorAnchors(s.db, s.data);
    expect(s.data.prepare("SELECT status, label_source, page_label FROM anchors WHERE quote_id = 1").get()).toEqual({ status: "orphaned", label_source: "pdf", page_label: "101" });

    // A replaced file that still lacks the words: searched, still orphaned, with its new file's source.
    s.data.prepare("UPDATE anchors SET label_source = NULL").run();
    putPaper("AAAA1111", "doe2021work", ["Rewritten again."], { sha: "sha-4" });
    expect(reanchorAnchors(s.db, s.data)).toEqual({ reanchored: 0, orphaned: 0, found: 0 });
    expect(s.data.prepare("SELECT status, sha256, label_source FROM anchors WHERE quote_id = 1").get()).toEqual({ status: "orphaned", sha256: "sha-4", label_source: "pdf" });
    expect(seq()).toBe(before);
  });
});

describe("following the files", () => {
  const kinds = () => (anchorChanges(s, null).body as { changes: { kind: string; anchor: Anchor | null }[] }).changes;

  it("moves an anchor when its file changes, orphans it when its words go, and finds it when they come back", () => {
    storeAnchor(s, { quote_id: 1, anchor: anchorOf() });
    expect(reanchorAnchors(s.db, s.data)).toEqual({ reanchored: 0, orphaned: 0, found: 0 });

    putPaper("AAAA1111", "doe2021work", ["A new cover page.", P1, P2], { sha: "sha-2" });
    expect(reanchorAnchors(s.db, s.data)).toMatchObject({ reanchored: 1 });
    expect(kinds().at(-1)).toMatchObject({ kind: "reanchored", anchor: { sha256: "sha-2", start_page: 1, page_label: "102" } });

    putPaper("AAAA1111", "doe2021work", ["Rewritten entirely."], { sha: "sha-3" });
    expect(reanchorAnchors(s.db, s.data)).toMatchObject({ orphaned: 1 });
    expect(kinds().at(-1)).toMatchObject({ kind: "orphaned" });
    // The same file isn't searched again.
    expect(reanchorAnchors(s.db, s.data)).toEqual({ reanchored: 0, orphaned: 0, found: 0 });

    putPaper("AAAA1111", "doe2021work", [P1], { sha: "sha-4" });
    expect(reanchorAnchors(s.db, s.data)).toMatchObject({ found: 1 });
    expect(kinds().at(-1)).toMatchObject({ kind: "found", anchor: { sha256: "sha-4", start_page: 0 } });
  });

  it("follows new page labels and a new extraction of the same file", () => {
    storeAnchor(s, { quote_id: 1, anchor: anchorOf() });
    s.db.prepare("UPDATE pages SET label = '5' WHERE attachment_key = 'PAAAA1111' AND page_index = 0").run();
    expect(reanchorAnchors(s.db, s.data)).toMatchObject({ reanchored: 1 });
    expect(kinds().at(-1)).toMatchObject({ kind: "reanchored", anchor: { page_label: "5" } });

    setPages("PAAAA1111", [`Running head.\n\n${P1}`, P2]);
    expect(reanchorAnchors(s.db, s.data)).toMatchObject({ reanchored: 1 });
    expect(kinds().at(-1)?.anchor?.start_offset).toBe(anchorOf().start_offset);
  });

  it("looks in the paper's other PDF when its own is gone", () => {
    storeAnchor(s, { quote_id: 1, anchor: anchorOf() });
    putPaper("AAAA1111", "doe2021work", [P1], { sha: "sha-9", attachment: "QAAAA1111" });
    s.db.prepare("DELETE FROM files WHERE attachment_key = 'PAAAA1111'").run();
    expect(reanchorAnchors(s.db, s.data)).toMatchObject({ reanchored: 1 });
    expect(kinds().at(-1)).toMatchObject({ anchor: { attachment: "QAAAA1111", sha256: "sha-9" } });
  });
});

describe("the items feed and the HTTP routes", () => {
  it("lists papers with text, each with its PDFs", () => {
    const feed = JSON.parse(itemsFeed(s).body) as { items: { key: string; sha256: string; pdfs: unknown[] }[] };
    expect(feed.items.map((i) => i.key)).toEqual(["AAAA1111", "BBBB2222", "CCCC3333"]);
    expect(feed.items[0]).toMatchObject({ library: LIB, citekey: "doe2021work", sha256: "sha-1", indexed_at: "2026-12-06", pdfs: [{ attachment: "PAAAA1111", sha256: "sha-1" }] });
  });

  it("serves them on the LAN", async () => {
    const server = await serveHttp(s, { host: "127.0.0.1", port: 0 });
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const v = await post("/api/verify", { item: "doe2021work", text: "A closing remark" });
    expect(v.status).toBe(200);
    const { anchor } = await v.json() as { anchor: Anchor };
    expect((await post("/api/anchors", { quote_id: 3, anchor })).status).toBe(201);
    expect(await (await fetch(`${base}/api/anchors/changes?since=0`)).json()).toMatchObject({ changes: [{ quote_id: 3, kind: "stored" }], last: 1 });
    expect((await fetch(`${base}/api/anchors/3`, { method: "DELETE" })).status).toBe(204);
    expect((await fetch(`${base}/api/anchors/3`)).status).toBe(405);
    expect((await fetch(`${base}/api/verify`, { method: "POST", body: "not json" })).status).toBe(400);
    const items = await fetch(`${base}/api/papers/items`);
    const etag = items.headers.get("etag")!;
    expect((await fetch(`${base}/api/papers/items`, { headers: { "if-none-match": etag } })).status).toBe(304);
  });
});

describe("the Reader's quotes, through quote-mcp", () => {
  const posted: Record<string, unknown>[] = [];
  let quoteMcp: string;

  async function fakeQuoteMcp(): Promise<string> {
    const { createServer } = await import("node:http");
    const server = createServer(async (req, res) => {
      const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (req.method === "GET" && req.url === `/api/papers/quotes?item=${encodeURIComponent(`zotero:${LIB}/AAAA1111`)}`) {
        return send(200, { item: { library: LIB, key: "AAAA1111" }, public_site: "quotes", public_site_built_at: "2026-12-09T09:19:52Z", quotes: [
          { id: 1, comment: "on page one", tags: ["work"], flags: [], admin_path: "/admin/quotes/1", public: { shown: true, held: null, promoted: true } },
          { id: 2, comment: null, tags: ["ligatures"], flags: [], admin_path: "/admin/quotes/2", not_adjustable: "it has marks" },
          { id: 3, comment: null, tags: [], flags: [], admin_path: "/admin/quotes/3" },
        ] });
      }
      if (req.method === "POST" && req.url === "/api/papers/quotes") {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw) as Record<string, unknown>;
        posted.push(body);
        if (body.text === "nowhere") return send(422, { error: "no-match", message: "Not in the paper.", closest: [{ file_page: 2, snippet: "…" }] });
        return send(201, { saved: true, quote: { id: 9 }, warnings: [] });
      }
      const adjust = /^\/api\/papers\/quotes\/(\d+)\/adjust$/.exec(req.url ?? "");
      if (req.method === "POST" && adjust) {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        posted.push({ ...(JSON.parse(raw) as object), id: adjust[1] });
        if (adjust[1] === "2") return send(422, { error: "not-adjustable", message: "It has marks." });
        if (adjust[1] === "3") return send(502, { error: "corpus-unavailable" });
        return send(200, { saved: true, adjusted: 1, quote: { id: 1 }, warnings: [] });
      }
      send(404, { error: "not found" });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  beforeEach(async () => {
    quoteMcp ??= await fakeQuoteMcp();
    s.config = loadConfig({ PAPERS_ZOTERO_LIBRARY: LIB, PAPERS_QUOTE_MCP_URL: quoteMcp });
  });

  it("highlights the quotes anchored on this PDF's pages, where the anchors here put them", async () => {
    const { readerPages } = await import("../src/web/reading.js");
    storeAnchor(s, { quote_id: 1, anchor: anchorOf() });
    storeAnchor(s, { quote_id: 2, anchor: anchorOf("doe2021work", "it was different after all") });
    // Quote 3 has no anchor here, so it isn't highlighted.
    const one = (await readerPages(s, "PAAAA1111", new URLSearchParams("start=1&count=1")))!;
    // Each quote's place on the public site, and the site's level, pass through for the Reader to label and outline.
    expect(one.quotes).toEqual([{ id: 1, start_page: 1, start_offset: anchorOf().start_offset, end_page: 1, end_offset: anchorOf().end_offset, comment: "on page one", tags: ["work"], flags: [], public: { shown: true, held: null, promoted: true } }]);
    expect(one.public_site).toBe("quotes");
    expect(one.quote_tags).toEqual(["ligatures", "work"]);
    const both = (await readerPages(s, "PAAAA1111", new URLSearchParams("start=1&count=2")))!;
    expect(both.quotes.map((q) => q.id)).toEqual([1, 2]);
    expect(both.quotes[1]).not.toHaveProperty("public");
    // Why a quote's ends can't be moved passes through too.
    expect(both.quotes.map((q) => q.not_adjustable)).toEqual([undefined, "it has marks"]);
  });

  it("moves a saved quote's ends as the person signed in, from the Reader only", async () => {
    const server = await serveHttp(s, { host: "127.0.0.1", port: 0 });
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const body = { text: "A closing", was: "A closing remark", at: { start_page: 2, start_offset: 0, end_page: 2, end_offset: 9 }, request_id: "a1" };
    const adjust = (id: number, b: unknown = body, headers: Record<string, string> = { "sec-fetch-site": "same-origin", "content-type": "application/json" }) =>
      fetch(`${base}/admin/papers/PAAAA1111/quotes/${id}`, { method: "POST", headers, body: JSON.stringify(b) });
    expect(await (await adjust(1)).json()).toEqual({ saved: true, quote: { id: 1 }, warnings: [] });
    expect(posted.at(-1)).toEqual({ ...body, id: "1", by: "LAN" });
    expect(await (await adjust(2)).json()).toMatchObject({ saved: false, reason: "It has marks." });
    // Another work's quote can't be moved through this paper's URL.
    const before = posted.length;
    const other = await adjust(900);
    expect([other.status, (await other.json() as { error: string }).error]).toEqual([404, "Quote 900 isn't one of this paper's quotes."]);
    expect(posted.length).toBe(before);
    const down = await adjust(3);
    expect([down.status, await down.json()]).toEqual([502, expect.objectContaining({ error: expect.stringMatching(/couldn't check/) })]);
    // A malformed request is refused here, and never reaches quote-mcp.
    const sent = posted.length;
    const { end_offset: _, ...noEnd } = body.at;
    for (const b of [
      {}, [], { ...body, text: " " }, { ...body, was: 1 }, { ...body, was: " " }, { ...body, at: null }, { ...body, at: [] }, { ...body, at: [2, 0, 2, 9] }, { ...body, at: noEnd },
      ...[{ start_page: 0 }, { end_page: 1.5 }, { start_offset: -1 }, { end_offset: "9" }, { end_offset: 2 ** 53 }].map((x) => ({ ...body, at: { ...body.at, ...x } })),
    ]) expect((await adjust(1, b)).status, JSON.stringify(b)).toBe(400);
    expect(posted.length).toBe(sent);
    expect((await adjust(1, body, { "sec-fetch-site": "cross-site", "content-type": "application/json" })).status).toBe(403);
    expect((await fetch(`${base}/admin/papers/PAAAA1111/quotes/1`)).status).toBe(405);
    expect((await fetch(`${base}/admin/papers/NOSUCH11/quotes/1`, { method: "POST", headers: { "sec-fetch-site": "same-origin", "content-type": "application/json" }, body: JSON.stringify(body) })).status).toBe(404);
  });

  it("saves a selection as the person signed in, from the Reader only", async () => {
    const server = await serveHttp(s, { host: "127.0.0.1", port: 0 });
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const save = (body: unknown, headers: Record<string, string> = { "sec-fetch-site": "same-origin", "content-type": "application/json" }) =>
      fetch(`${base}/admin/papers/PAAAA1111/quotes`, { method: "POST", headers, body: JSON.stringify(body) });
    const ok = await save({ text: "A closing remark", page: 2, comment: "end", tags: ["x"], request_id: "r1" });
    expect(await ok.json()).toEqual({ saved: true, quote: { id: 9 }, warnings: [] });
    expect(posted.at(-1)).toEqual({ work: `zotero:${LIB}/AAAA1111`, text: "A closing remark", file_page: 2, comment: "end", tags: ["x"], request_id: "r1", by: "LAN" });
    expect(await (await save({ text: "nowhere", page: 1 })).json()).toMatchObject({ saved: false, reason: "Not in the paper.", closest: [{ page: 2 }] });
    expect((await save({ text: "x" }, { "sec-fetch-site": "cross-site", "content-type": "application/json" })).status).toBe(403);
    expect((await save({ text: "x" }, { "sec-fetch-site": "same-origin", "content-type": "text/plain" })).status).toBe(415);
    expect((await save({ text: "" })).status).toBe(400);
    expect(savedBy({ via: "access", email: "a@example.org", subject: "s1" })).toBe("a@example.org");
    expect(savedBy({ via: "access", subject: "s1" })).toBe("access:s1");
    const redirect = await fetch(`${base}/admin/quotes/9`, { redirect: "manual" });
    expect(redirect.headers.get("location")).toBe(`${quoteMcp}/admin/quotes/9`);
  });
});
