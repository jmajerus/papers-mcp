import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { getMeta, openData, openIndex } from "../src/db.js";
import { relabel } from "../src/indexer.js";
import { dryRunText, labelDryRun } from "../src/label-dry-run.js";
import { LABEL_RULES } from "../src/labels.js";
import { md5 } from "../src/webdav.js";
import { type Anchor, anchorChanges, deleteAnchor, itemsFeed, storeAnchor, verifyPassage } from "../src/anchors.js";
import { type Stores, ToolError, citePassage, paperOutline, papersFeed, papersStatus, pinPageLabels, readPaper, renderPaperPage, resolvePaper, searchPapers } from "../src/papers.js";
import { stopPdfWorkers } from "../src/pdf.js";
import { refresh } from "../src/refresh.js";
import { serveHttp } from "../src/server.js";
import { makePdf, prose, zoteroZip } from "./fixtures.js";

/**
 * The whole path against stand-ins for the three services papers-mcp reads: the Zotero API (as holdings-mcp's
 * mirror answers it), the WebDAV store, and holdings-mcp's bibliography.
 */

interface Item { key: string; version: number; data: Record<string, unknown> }
const zotero = { version: 10, items: [] as Item[], deleted: [] as { key: string; version: number }[] };
const webdav = new Map<string, Uint8Array>();
/** quote-mcp's stand-in: the requests it got, and what it answers (undefined: the connection drops). */
const quotes = { told: [] as string[], answer: { status: 200, body: { folded: [], errors: [] } } as { status: number; body: unknown } | undefined };
const servers: http.Server[] = [];
let dir: string;
let s: Stores;

function listen(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
}

function put(key: string, data: Record<string, unknown>) {
  zotero.version++;
  zotero.items = zotero.items.filter((i) => i.key !== key);
  zotero.items.push({ key, version: zotero.version, data: { key, ...data } });
}

const article = makePdf(Array.from({ length: 4 }, (_, i) => [
  i === 1 ? "Overqualification is a mismatch between a worker's education and the job's requirements. " + prose(i) : prose(i),
  prose(i + 20),
]), { firstFolio: 347, head: "Journal of Work 12(3)" });
const scan = makePdf([["x"], ["y"]]);

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "papers-mcp-test-"));
  const zoteroUrl = await listen((req, res) => {
    const url = new URL(req.url!, "http://x");
    const since = Number(url.searchParams.get("since") ?? 0);
    const headers = { "content-type": "application/json", "last-modified-version": String(zotero.version) };
    if (url.pathname.endsWith("/deleted")) return void res.writeHead(200, headers).end(JSON.stringify({ items: zotero.deleted.filter((d) => d.version > since).map((d) => d.key) }));
    const types = (url.searchParams.get("itemType") ?? "").split("||").map((t) => t.trim());
    const all = zotero.items.filter((i) => i.version > since && types.includes(String(i.data.itemType)));
    const start = Number(url.searchParams.get("start") ?? 0);
    const limit = Number(url.searchParams.get("limit") ?? 25);
    res.writeHead(200, { ...headers, "total-results": String(all.length) }).end(JSON.stringify(all.slice(start, start + limit)));
  });
  const webdavUrl = await listen((req, res) => {
    if (req.headers.authorization !== `Basic ${Buffer.from("papers:secret").toString("base64")}`) return void res.writeHead(401).end();
    const zip = webdav.get(req.url!.slice(1));
    if (!zip) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/zip" }).end(Buffer.from(zip));
  });
  const holdingsUrl = await listen((req, res) => {
    const params = new URL(req.url!, "http://x").searchParams;
    const citekey = params.get("citekeys");
    const key = params.get("keys");
    const items = citekey === "vaisey2006education" ? [{ id: citekey, type: "article-journal", title: "Education and its Discontents", "container-title": "Journal of Work", page: "347-350", DOI: "10.1/x" }]
      : key === "zotero:users/1/PAPER003" ? [{ id: key, type: "article-journal", title: "Not Yet Uploaded" }] : [];
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ items, unfiled: [], ambiguous: [], missing: items.length ? [] : [citekey ?? key] }));
  });

  const quotesUrl = await listen((req, res) => {
    quotes.told.push(`${req.method} ${req.url}`);
    if (!quotes.answer) return void req.socket.destroy();
    res.writeHead(quotes.answer.status, { "content-type": "application/json" }).end(JSON.stringify(quotes.answer.body));
  });

  put("PAPER001", { itemType: "journalArticle", title: "Education and its Discontents", date: "2006", pages: "347-350", publicationTitle: "Journal of Work", DOI: "10.1/x",
    creators: [{ creatorType: "author", lastName: "Vaisey", firstName: "Stephen" }], citationKey: "vaisey2006education" });
  put("ATTACH01", { itemType: "attachment", parentItem: "PAPER001", linkMode: "imported_url", contentType: "application/pdf", filename: "Vaisey 2006.pdf", md5: md5(article), dateAdded: "2014-04-02T13:06:15Z" });
  put("PAPER002", { itemType: "report", title: "A Scanned Report", date: "1990", creators: [{ creatorType: "author", name: "Ministry of Labour" }] });
  put("ATTACH02", { itemType: "attachment", parentItem: "PAPER002", linkMode: "imported_file", contentType: "application/pdf", filename: "scan.pdf", md5: md5(scan) });
  put("PAPER003", { itemType: "journalArticle", title: "Not Yet Uploaded", date: "2020" });
  put("ATTACH03", { itemType: "attachment", parentItem: "PAPER003", linkMode: "imported_file", contentType: "application/pdf", filename: "later.pdf", md5: "0".repeat(32) });
  put("BOOK0001", { itemType: "book", title: "A Book, Corpus-mcp's" });
  put("MANUSC01", { itemType: "manuscript", title: "The Owner's Own Draft" });
  put("ATTACH05", { itemType: "attachment", parentItem: "MANUSC01", linkMode: "imported_file", contentType: "application/pdf", filename: "draft.pdf", md5: "2".repeat(32) });
  put("ATTACH04", { itemType: "attachment", parentItem: "BOOK0001", linkMode: "imported_file", contentType: "application/pdf", filename: "book.pdf", md5: "1".repeat(32) });
  webdav.set("ATTACH01.zip", zoteroZip("Vaisey 2006.pdf", article));
  webdav.set("ATTACH02.zip", zoteroZip("scan.pdf", scan));

  const config = loadConfig({
    PAPERS_DB: join(dir, "papers.db"), PAPERS_DATA_DB: join(dir, "data.db"), PAPERS_FILES: join(dir, "files"),
    PAPERS_ZOTERO_API: zoteroUrl, PAPERS_ZOTERO_LIBRARY: "users/1",
    PAPERS_WEBDAV_URL: webdavUrl, PAPERS_WEBDAV_USERNAME: "papers", PAPERS_WEBDAV_PASSWORD: "secret", PAPERS_HOLDINGS_URL: holdingsUrl,
    PAPERS_QUOTE_MCP_URL: quotesUrl,
  });
  s = { db: openIndex(config.dbPath), data: openData(config.dataDbPath), config };
  const r = await refresh(s);
  expect(r.error).toBeUndefined();
}, 60_000);

afterAll(() => {
  stopPdfWorkers();
  for (const server of servers) server.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("indexing", () => {
  it("indexes the papers' PDFs, leaves books out, and says what it couldn't read", () => {
    const status = papersStatus(s);
    expect(status.papers).toEqual({ total: 3, with_pdf: 3, without_pdf: 0, searchable: 1 });
    expect(status.files).toEqual({ indexed: 1, no_text: 1, missing: 1 });
    expect(status.page_labels).toMatchObject({ inferred: 1 });
    expect(status.problems.map((p) => (p as { attachment: string }).attachment).sort()).toEqual(["ATTACH02", "ATTACH03"]);
  });

  it("picks up a file once it reaches the WebDAV server", async () => {
    const later = makePdf([[prose(3), prose(4)], [prose(5), prose(6)]]);
    put("ATTACH03", { itemType: "attachment", parentItem: "PAPER003", linkMode: "imported_file", contentType: "application/pdf", filename: "later.pdf", md5: md5(later) });
    webdav.set("ATTACH03.zip", zoteroZip("later.pdf", later));
    const r = await refresh(s);
    expect(r.index).toMatchObject({ indexed: 1, missing: 0 });
    expect(papersStatus(s).files).toEqual({ indexed: 2, no_text: 1 });
  });
});

describe("tools", () => {
  it("resolves a paper by item key, attachment key, citekey, and zotero key", () => {
    for (const id of ["PAPER001", "ATTACH01", "@vaisey2006education", "zotero:users/1/PAPER001"]) expect(resolvePaper(s, id).key).toBe("PAPER001");
    expect(() => resolvePaper(s, "BOOK0001")).toThrow(ToolError);
    expect(() => resolvePaper(s, "MANUSC01")).toThrow(ToolError);
  });

  it("searches with the printed page and a snippet", () => {
    const { results } = searchPapers(s, { query: "overqualification mismatch" });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ paper: "PAPER001", citekey: "vaisey2006education", file_page: 2, page_label: "348", venue: "Journal of Work" });
    expect(results[0].snippet).toContain("«Overqualification»");
    expect(searchPapers(s, { query: "overqualification", author: "Nobody" }).results).toHaveLength(0);
  });

  it("refuses a reversed range", () => {
    expect(() => readPaper(s, { paper: "PAPER001", file_page: 3, end_file_page: 2 })).toThrow(/ends \(file_page 2\) before it starts/);
  });

  it("reads by printed page", () => {
    const text = readPaper(s, { paper: "vaisey2006education", page_label: "348" });
    expect(text).toContain("— file_page 2 · page 348 —");
    expect(text).toContain("Overqualification is a mismatch");
  });

  it("gives the outline's page labels with their source", () => {
    const outline = paperOutline(s, "PAPER001") as { page_labels: { source: string; first: string; last: string; inferred: { first_page_printed: string } } };
    expect(outline.page_labels).toMatchObject({ source: "inferred", first: "347", last: "350", inferred: { first_page_printed: "347" } });
  });

  it("cites with the CSL record from holdings and a printed-page locator", async () => {
    const c = await citePassage(s, { paper: "PAPER001", file_page: 2, end_file_page: 3 });
    expect(c.csl).toMatchObject({ id: "vaisey2006education", type: "article-journal", "container-title": "Journal of Work" });
    expect(c.locator).toEqual({ label: "page", locator: "348–349" });
    expect(c.warnings?.[0]).toMatch(/read from the folios/);
  });

  it("asks holdings for an item without a citekey by its Zotero key", async () => {
    const c = await citePassage(s, { paper: "PAPER003" });
    expect(c.csl).toMatchObject({ id: "zotero:users/1/PAPER003", title: "Not Yet Uploaded" });
    expect(c.warnings).toContain("The Zotero item has no citekey yet (Better BibTeX gives one when it syncs), so the CSL id is its Zotero key.");
  });

  it("says a scan has no text layer", () => {
    expect(readPaper(s, { paper: "PAPER002" })).toContain("no text layer");
    // Its few stray characters aren't searchable, as status and the feed say.
    expect(searchPapers(s, { query: "x" }).results).toHaveLength(0);
    expect((paperOutline(s, "PAPER002") as { pdfs: { status: string }[] }).pdfs[0].status).toBe("no_text");
  });

  it("pins a numbering and applies it at once", () => {
    const r = pinPageLabels(s, { paper: "PAPER003", file_page: 1, page_label: "21" }, "test");
    expect(r).toMatchObject({ label_source: "pinned", first_page_label: "21", last_page_label: "22" });
    expect(pinPageLabels(s, { paper: "PAPER003", clear: true }).label_source).toBe("file");
    expect(() => pinPageLabels(s, { paper: "PAPER003", file_page: 1, page_label: "abc" })).toThrow(/arabic nor a roman/);
  });

  it("never cites a file position as a page", async () => {
    for (const args of [{ file_page: 1 }, { file_page: 1, end_file_page: 2 }, { file_page: 2 }]) {
      const c = await citePassage(s, { paper: "PAPER003", ...args });
      expect(c.locator).toBeNull();
      expect(c.position).toMatchObject({ file_page: args.file_page, page_label: null, end_page_label: null, label_source: "file" });
      expect(c.warnings?.join(" ")).toMatch(/render_page.*pin_page_labels.*unpaginated: true/);
    }
  });

  it("pins a PDF as unpaginated, which verify and the anchor feed follow", () => {
    const text = (s.db.prepare("SELECT text FROM pages WHERE attachment_key = 'ATTACH03' AND page_index = 1").pluck().get() as string).slice(0, 80).trim();
    const verify = () => verifyPassage(s, { item: "PAPER003", text }).body as Record<string, unknown> & { anchor: Anchor };
    const last = () => (anchorChanges(s, null).body as { changes: { kind: string; anchor: Anchor }[] }).changes.at(-1);
    // File positions: kept for read_paper, never sent to quote-mcp as printed pages.
    expect(readPaper(s, { paper: "PAPER003", file_page: 2 })).toContain("file_page 2 · page 2");
    expect(verify()).toMatchObject({ match: true, file_page: 2, page_label: null, end_page_label: null, locator: null, label_source: "file",
      anchor: { page_label: null, end_page_label: null, label_source: "file" } });
    expect(storeAnchor(s, { quote_id: 7, anchor: verify().anchor }).status).toBe(201);

    expect(pinPageLabels(s, { paper: "PAPER003", file_page: 1, page_label: "21" }).label_source).toBe("pinned");
    expect(last()).toMatchObject({ kind: "reanchored", anchor: { page_label: "22", label_source: "pinned" } });

    expect(pinPageLabels(s, { paper: "PAPER003", unpaginated: true }, "test")).toMatchObject({ label_source: "unpaginated", first_page_label: null, last_page_label: null });
    expect(last()).toMatchObject({ kind: "reanchored", anchor: { page_label: null, end_page_label: null, label_source: "unpaginated" } });
    expect(verify()).toMatchObject({ page_label: null, locator: null, label_source: "unpaginated" });
    expect((paperOutline(s, "PAPER003") as { page_labels: { source: string; note?: string } }).page_labels).toMatchObject({ source: "unpaginated", note: expect.stringContaining("unpaginated") });
    expect(s.data.prepare("SELECT ranges, unpaginated FROM label_pins WHERE attachment_key = 'ATTACH03'").get()).toEqual({ ranges: "[]", unpaginated: 1 });

    for (const bad of [{ file_page: 1, page_label: "3" }, { ranges: [{ file_page: 1, page_label: "3" }] }, { clear: true }]) {
      expect(() => pinPageLabels(s, { paper: "PAPER003", unpaginated: true, ...bad })).toThrow(/can't be given with/);
    }
    expect(pinPageLabels(s, { paper: "PAPER003", clear: true }).label_source).toBe("file");
    expect(last()).toMatchObject({ kind: "reanchored", anchor: { page_label: null, label_source: "file" } });
    deleteAnchor(s, 7);
  });

  it("explains a PDF detected as unpaginated, and decides again with the maker of a PDF indexed before it was kept", async () => {
    const outline = () => (paperOutline(s, "PAPER003") as { page_labels: Record<string, unknown> }).page_labels;
    s.db.prepare("UPDATE files SET pdf_producer = 'calibre 7.2.0', pdf_metadata_read = 1 WHERE attachment_key = 'ATTACH03'").run();
    expect(relabel(s.db, s.data, "ATTACH03")).toBe("unpaginated");
    expect(outline()).toMatchObject({ source: "unpaginated", pdf_producer: "calibre 7.2.0", note: expect.stringMatching(/^Detected as unpaginated: calibre made it/) });
    expect((await citePassage(s, { paper: "PAPER003", file_page: 1 })).locator).toBeNull();

    // As schema 7 left them: no maker read. The refresh reads it from the kept copy and decides the labels again.
    s.db.prepare("UPDATE files SET pdf_producer = NULL, pdf_creator = NULL, pdf_metadata_read = NULL").run();
    const r = await refresh(s);
    expect(r.error).toBeUndefined();
    expect(s.db.prepare("SELECT COUNT(*) FROM files WHERE page_count IS NOT NULL AND pdf_metadata_read IS NULL").pluck().get()).toBe(0);
    expect(getMeta(s.db, "label_rules")).toBe(LABEL_RULES);
    expect(outline()).toMatchObject({ source: "file" });
    expect(s.db.prepare("SELECT label_source FROM files WHERE attachment_key = 'ATTACH01'").pluck().get()).toBe("inferred");
  });

  it("dry-runs the label decision: what would move, with its quotes, and nothing written", () => {
    const text = (s.db.prepare("SELECT text FROM pages WHERE attachment_key = 'ATTACH03' AND page_index = 1").pluck().get() as string).slice(0, 80).trim();
    storeAnchor(s, { quote_id: 8, anchor: (verifyPassage(s, { item: "PAPER003", text }).body as { anchor: Anchor }).anchor });
    expect(labelDryRun(s.db, s.data, s.config.filesDir).changes).toEqual([]);
    // A maker the stored decision didn't have: the dry run says what deciding again would do.
    s.db.prepare("UPDATE files SET pdf_producer = 'wkhtmltopdf 0.12', pdf_metadata_read = 1 WHERE attachment_key = 'ATTACH03'").run();
    const r = labelDryRun(s.db, s.data, s.config.filesDir);
    expect(r.moves).toEqual({ "file → unpaginated": { pdfs: 1, anchors: 1 } });
    expect(r.changes[0]).toMatchObject({ attachment: "ATTACH03", label_source: "file", would_be: "unpaginated", detected: { tier: 1, producer: "wkhtmltopdf" },
      anchors: [{ quote_id: 8, file_page: 2, page_label: null, would_be: null }] });
    expect(r.sources).toEqual({ now: { file: 2, inferred: 1 }, would_be: { file: 1, unpaginated: 1, inferred: 1 } });
    expect(dryRunText(r)).toContain("file → unpaginated: 1 PDF(s), 1 verified anchor(s)");
    expect(s.db.prepare("SELECT label_source FROM files WHERE attachment_key = 'ATTACH03'").pluck().get()).toBe("file");
    s.db.prepare("UPDATE files SET pdf_producer = NULL WHERE attachment_key = 'ATTACH03'").run();
    deleteAnchor(s, 8);
  });

  it("dry-runs against a data.db from before schema 5, reading its pins without migrating it", () => {
    const path = join(dir, "data-v4.db");
    const old = new Database(path);
    old.exec(`CREATE TABLE label_pins (attachment_key TEXT PRIMARY KEY, md5 TEXT, ranges TEXT NOT NULL, pinned_by TEXT, pinned_at TEXT NOT NULL);
      INSERT INTO label_pins VALUES ('ATTACH03', NULL, '[{"file_page":1,"page_label":"5"}]', NULL, '2026-01-01');
      CREATE TABLE anchors (quote_id INTEGER PRIMARY KEY, library TEXT NOT NULL, item_key TEXT NOT NULL, attachment_key TEXT NOT NULL, sha256 TEXT,
        start_page INTEGER NOT NULL, start_offset INTEGER NOT NULL, end_page INTEGER NOT NULL, end_offset INTEGER NOT NULL,
        page_label TEXT, end_page_label TEXT, section TEXT, prefix TEXT NOT NULL, suffix TEXT NOT NULL, text TEXT NOT NULL, reading TEXT,
        status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      PRAGMA user_version = 4;`);
    old.close();
    const data = new Database(path, { readonly: true, fileMustExist: true });
    expect(labelDryRun(s.db, data, s.config.filesDir).moves).toEqual({ "file → pinned": { pdfs: 1, anchors: 0 } });
    data.close();
    expect(new Database(path).pragma("user_version", { simple: true })).toBe(4);
  });

  it("renders a page in the worker", async () => {
    const { image, caption } = await renderPaperPage(s, { paper: "PAPER001", page_label: "349", scale: 0.5 });
    expect(Buffer.from(image.png, "base64").subarray(1, 4).toString()).toBe("PNG");
    expect(caption).toContain("file_page 3 (page 349, inferred)");
  }, 30_000);
});

describe("the holdings feed and the server", () => {
  it("lists papers with text, and the ETag follows the content", async () => {
    const feed = papersFeed(s);
    const body = JSON.parse(feed.body) as { version: number; papers: { zotero: { key: string }; pdfs: unknown[] }[] };
    expect(body.version).toBe(1);
    expect(body.papers.map((p) => p.zotero.key)).toEqual(["PAPER001", "PAPER003"]);

    const base = await new Promise<string>((resolve) => {
      void serveHttp(s, { host: "127.0.0.1", port: 0, access: { lanHosts: [] } }).then((server) => {
        servers.push(server);
        resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      });
    });
    const first = await fetch(`${base}/api/holdings/papers`);
    expect(first.status).toBe(200);
    expect(await fetch(`${base}/api/holdings/papers`, { headers: { "if-none-match": first.headers.get("etag")! } }).then((r) => r.status)).toBe(304);
    // Through Cloudflare (its headers present), the feed is not served, and nothing passes without a token.
    expect(await fetch(`${base}/api/holdings/papers`, { headers: { "cf-ray": "x" } }).then((r) => r.status)).toBe(401);
    expect(await fetch(`${base}/health`).then((r) => r.json())).toMatchObject({ ok: true, papers: { searchable: 2 } });
  });

  it("forgets a paper Zotero trashed", async () => {
    put("PAPER003", { itemType: "journalArticle", title: "Not Yet Uploaded", date: "2020", deleted: 1 });
    const r = await refresh(s);
    expect(r.index?.removed).toBe(1);
    expect(searchPapers(s, { query: "social", paper: "PAPER001" }).results.length).toBeGreaterThan(0);
    expect(() => resolvePaper(s, "PAPER003")).toThrow(/trash/);
  });
});

// quote-mcp checks a quote against a paper's PDF only once its copy of GET /api/papers/items lists the paper.
describe("telling quote-mcp the papers with text changed", () => {
  const told = () => getMeta(s.db, "quotes_told");
  const retitle = (citationKey: string) => put("PAPER001", { itemType: "journalArticle", title: "Education and its Discontents", date: "2006", citationKey });

  it("asks it to refresh when the list changed, and not when it didn't", async () => {
    await vi.waitFor(() => expect(told()).toBe(itemsFeed(s).etag));
    quotes.told = [];
    await refresh(s);
    // A paper without a PDF is in Zotero, but not on the list.
    put("PAPER004", { itemType: "journalArticle", title: "No PDF", date: "2021" });
    expect((await refresh(s)).sync?.fetched).toBe(1);
    expect(told()).toBe(itemsFeed(s).etag);
    retitle("vaisey2006a");
    await refresh(s);
    await vi.waitFor(() => expect(told()).toBe(itemsFeed(s).etag));
    expect(quotes.told).toEqual(["POST /api/refresh"]);
  });

  it("logs a refusal, what it couldn't refresh, and no answer, and asks again at the next refresh", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const before = told();
      retitle("vaisey2006b");
      const cases: [typeof quotes.answer, RegExp][] = [
        [{ status: 503, body: {} }, /quote-mcp answered 503/],
        [{ status: 200, body: { folded: [], errors: ["papers-mcp's items: no answer"] } }, /couldn't refresh everything.*papers-mcp's items: no answer/],
        [{ status: 200, body: {} }, /answered 200 without saying what it refreshed/],
        [{ status: 200, body: undefined }, /answered 200 without saying what it refreshed/],
        [undefined, /quote-mcp can't be reached/],
      ];
      for (const [answer, line] of cases) {
        logged.mockClear();
        quotes.answer = answer;
        expect((await refresh(s)).error).toBeUndefined();
        await vi.waitFor(() => expect(logged.mock.calls.flat().join(" ")).toMatch(line));
        expect(told()).toBe(before);
      }
      quotes.answer = { status: 200, body: { folded: [], errors: [] } };
      await refresh(s);
      await vi.waitFor(() => expect(told()).toBe(itemsFeed(s).etag));
    } finally {
      logged.mockRestore();
    }
  });

  it("asks nothing with PAPERS_QUOTE_MCP_URL off", async () => {
    quotes.told = [];
    retitle("vaisey2006c");
    await refresh({ ...s, config: { ...s.config, quoteMcpUrl: null } });
    expect(told()).not.toBe(itemsFeed(s).etag);
    expect(quotes.told).toEqual([]);
  });
});
