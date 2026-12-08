import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Candidate, calibreWorklist, fileCalibrePapers, filedFeed, identifierOf, reconcileCalibre, sameTitle, syncCandidates } from "../src/calibre.js";
import { loadConfig } from "../src/config.js";
import { getMeta, openData, openIndex } from "../src/db.js";
import { intakePage, intakeWorklist } from "../src/intake.js";
import type { Stores } from "../src/papers.js";
import { calibreAction } from "../src/web/intakeForms.js";
import { setZoteroConnector } from "../src/zoteroMcp.js";

/** The Calibre migration (src/calibre.ts), against stand-ins for corpus-mcp's candidates feed and Crossref. */

const LIB = "users/827407";
const CORPUS = "http://corpus.test";

const cand = (uuid: string, c: Partial<Candidate>): Candidate => ({
  calibre_uuid: uuid, book_id: `main:${uuid.length}`, title: "", authors: [], year: 2020, page_count: 12, sha256: `sha-${uuid}`,
  dois: [], arxiv: [], isbns: [], signals: ["no-isbn", "pages<=60"], zotero: null, ...c,
});

const FEED: Candidate[] = [
  cand("u-new", { title: "A New Paper on Work", authors: ["Ann Doe"], dois: [{ doi: "10.1000/new.1", page: 1 }], signals: ["doi-in-text"] }),
  cand("u-wrong", { title: "Something Entirely Different", dois: [{ doi: "10.1000/new.1", page: 2 }] }),
  cand("u-late", { title: "Late DOI Only", dois: [{ doi: "10.1000/cited.9", page: 12 }] }),
  cand("u-have", { title: "Already Here", dois: [{ doi: "10.1000/have.1", page: null }], signals: ["calibre-identifier-doi"] }),
  cand("u-zot", { title: "Matched Without PDF", zotero: { library: LIB, key: "ZNOPDF01", citekey: "z2020", matched_by: "isbn" } }),
  cand("u-book", { title: "Plainly a Book", page_count: 40 }),
];
let feedEtag = '"v1"';
const crossref: Record<string, unknown> = {
  "10.1000/new.1": { DOI: "10.1000/new.1", title: ["A New Paper on Work"], author: [{ family: "Doe", given: "Ann" }], issued: { "date-parts": [[2021]] }, type: "journal-article" },
};
const requests: string[] = [];
let s: Stores;

function putItem(key: string, d: { title: string; doi?: string; extra?: string }, pdf?: { sha?: string; indexed?: boolean }) {
  s.db.prepare("INSERT OR REPLACE INTO items (key, version, item_type, title, doi, citekey, data) VALUES (?, 1, 'journalArticle', ?, ?, ?, ?)")
    .run(key, d.title, d.doi ?? null, `c${key.toLowerCase()}`, JSON.stringify({ key, title: d.title, DOI: d.doi ?? "", extra: d.extra ?? "" }));
  if (pdf) {
    s.db.prepare("INSERT OR REPLACE INTO attachments (key, version, parent_key, content_type, link_mode, date_added) VALUES (?, 1, ?, 'application/pdf', 'imported_file', '2026')").run(`P${key}`, key);
    if (pdf.indexed !== false) {
      s.db.prepare("INSERT OR REPLACE INTO files (attachment_key, status, page_count, checked_at, indexed_at, sha256) VALUES (?, 'indexed', 3, 't', '2026-12-07T00:00:00Z', ?)")
        .run(`P${key}`, pdf.sha ?? "sha-other");
    }
  }
}

beforeEach(() => {
  requests.length = 0;
  vi.stubGlobal("fetch", async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push(url.toString());
    const json = (v: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(v), { status: 200, headers });
    if (url.origin === CORPUS && url.pathname === "/api/papers/candidates") {
      const match = (init?.headers as Record<string, string> | undefined)?.["if-none-match"];
      return match === feedEtag ? new Response(null, { status: 304 }) : json({ version: 1, candidates: FEED }, { etag: feedEtag });
    }
    if (url.host === "api.crossref.org") {
      if (url.pathname === "/works") {
        return json({ message: { items: [{ DOI: "10.5/cand", title: ["A Candidate Match"], type: "journal-article", issued: { "date-parts": [[2019]] }, score: 50 }] } });
      }
      const w = crossref[decodeURIComponent(url.pathname.replace("/works/", ""))];
      return w ? json({ message: w }) : new Response("", { status: 404 });
    }
    if (url.host === "api.openalex.org") return new Response("", { status: 404 });
    return new Response("", { status: 500 });
  });
  s = { db: openIndex(":memory:"), data: openData(":memory:"), config: loadConfig({ PAPERS_ZOTERO_LIBRARY: LIB, PAPERS_CORPUS_URL: CORPUS, PAPERS_QUOTE_MCP_URL: "off" }) };
  putItem("HAVE0001", { title: "Already Here", doi: "10.1000/have.1" }, { sha: "sha-u-have" });
  putItem("ZNOPDF01", { title: "Matched Without PDF" });
});

afterEach(() => { vi.unstubAllGlobals(); setZoteroConnector(null); });

describe("matching rules", () => {
  it("files by an identifier on the first pages only", () => {
    expect(identifierOf(FEED[0])).toEqual({ kind: "doi", doi: "10.1000/new.1" });
    expect(identifierOf(FEED[2])).toBeNull();
    expect(identifierOf(FEED[3])).toEqual({ kind: "doi", doi: "10.1000/have.1" });
    expect(identifierOf(cand("x", { arxiv: [{ id: "2101.00001", page: 1 }] }))).toEqual({ kind: "arxiv", arxiv: "2101.00001" });
  });

  it("compares titles by their longer words", () => {
    expect(sameTitle("A New Paper on Work", "A new paper on work: with a subtitle")).toBe(true);
    expect(sameTitle("Microsoft Word - LesterBook.doc", "Labour markets in transition")).toBe(false);
  });
});

describe("the candidates feed", () => {
  it("copies corpus-mcp's list, and asks again only with its ETag", async () => {
    expect(await syncCandidates(s)).toBeNull();
    expect(calibreWorklist(s).total).toBe(6);
    expect(await syncCandidates(s)).toBeNull();
    expect(calibreWorklist(s).total).toBe(6);
    expect(getMeta(s.db, "calibre_etag")).toBe('"v1"');
  });

  it("drops the copy when corpus-mcp is turned off or stops serving the list", async () => {
    await syncCandidates(s);
    s.config = { ...s.config, corpusUrl: null };
    expect(await syncCandidates(s)).toBeNull();
    expect(calibreWorklist(s).total).toBe(0);
    expect(getMeta(s.db, "calibre_etag")).toBeUndefined();
    s.config = { ...s.config, corpusUrl: CORPUS };
    await syncCandidates(s);
    expect(calibreWorklist(s).total).toBe(6);
    const saved = feedEtag;
    feedEtag = "gone";
    vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
    await syncCandidates(s);
    expect(calibreWorklist(s).total).toBe(0);
    feedEtag = saved;
  });

  it("puts each record where it stands", async () => {
    await syncCandidates(s);
    const states = Object.fromEntries(calibreWorklist(s, { limit: 100 }).records.map((r) => [r.calibre_uuid, r.state]));
    expect(states).toEqual({ "u-new": "add", "u-wrong": "add", "u-late": "match", "u-have": "filed", "u-zot": "attach", "u-book": "match" });
  });
});

describe("a batch", () => {
  beforeEach(async () => { await syncCandidates(s); });

  it("adds a new paper with its Calibre PDF and UUID, attaches to a matched item, and leaves a mismatch to a person", async () => {
    const out = await fileCalibrePapers(s, { calibre: ["u-new", "u-zot", "u-wrong", "u-late", "u-have"] }, "owner@example.org");
    const action = Object.fromEntries(out.records.map((r) => [r.calibre_uuid, r.action]));
    expect(action).toEqual({ "u-new": "add", "u-zot": "attach", "u-wrong": "confirm", "u-late": "confirm", "u-have": "filed" });
    const add = out.batch.find((b) => b.calibre_uuid === "u-new")!.calls;
    expect(add.map((c) => c.tool)).toEqual(["zotero_add_item", "zotero_attach_file", "zotero_batch_update", "zotero_update_item"]);
    expect(add[3]).toMatchObject({ when: "added", arguments: { item_key: "<the key zotero_add_item returned>", fields: { citation_key: "doe2021new" } } });
    expect(add[0].arguments).toMatchObject({ source: "10.1000/new.1", source_type: "doi", attach_mode: "none", if_exists: "file", collections: ["Papers MCP/Staging"] });
    expect(add[1].arguments).toEqual({ item_key: "<the key zotero_add_item returned>", url: `${CORPUS}/api/papers/candidates/u-new/file`, filename: "Doe - 2021 - A New Paper on Work.pdf" });
    expect(add[2].arguments).toEqual({ item_keys: ["<the key zotero_add_item returned>"], set_keys: { "Calibre UUID": "u-new" } });
    expect(out.batch.find((b) => b.calibre_uuid === "u-zot")!.calls).toEqual([
      { tool: "zotero_attach_file", arguments: { item_key: "ZNOPDF01", url: `${CORPUS}/api/papers/candidates/u-zot/file`, filename: "Matched Without PDF.pdf" } },
    ]);
    const wrong = out.records.find((r) => r.calibre_uuid === "u-wrong")!;
    expect(wrong.candidates).toEqual(expect.arrayContaining([expect.objectContaining({ doi: "10.1000/new.1" }), expect.objectContaining({ doi: "10.5/cand" })]));
    expect(calibreWorklist(s, { state: "confirm" }).records.map((r) => r.calibre_uuid).sort()).toEqual(["u-late", "u-wrong"]);
    // Calibre rows stay off the identifier worklist's lookups.
    expect((await intakeWorklist(s, {}, false)).lookups.items).toEqual([]);
    // Filed again before the calls are made: the same calls, not a second add.
    const again = await fileCalibrePapers(s, { calibre: ["u-new", "u-zot"] });
    expect(again.records.map((r) => r.action)).toEqual(["prepared", "prepared"]);
    expect(again.batch).toEqual(out.batch.filter((b) => b.calibre_uuid === "u-new" || b.calibre_uuid === "u-zot"));
  });

  it("files from the intake page: the new item's key goes into each later call, and returns books", async () => {
    await fileCalibrePapers(s, { calibre: ["u-new"] });
    const calls: { tool: string; args: Record<string, unknown> }[] = [];
    setZoteroConnector(async () => ({
      async call(tool, args) { calls.push({ tool, args }); return tool === "zotero_add_item" ? "Item key: `NEWKEY02`" : "Done."; },
      async close() {},
    }));
    const out = await calibreAction(s, new URLSearchParams([["do", "file"], ["record", "u-new"]]));
    expect(out.message).toContain("Sent 1 filing");
    expect(calls.map((c) => c.tool)).toEqual(["zotero_add_item", "zotero_attach_file", "zotero_batch_update", "zotero_update_item"]);
    expect(calls[3].args).toMatchObject({ item_key: "NEWKEY02", fields: { citation_key: expect.any(String) } });
    expect(calls[2].args).toEqual({ item_keys: ["NEWKEY02"], set_keys: { "Calibre UUID": "u-new" } });
    expect(calibreWorklist(s, { state: "sent" }).records.map((r) => r.calibre_uuid)).toEqual(["u-new"]);
    // Sent is final until the refresh shows it filed: nothing is prepared again.
    const again = await fileCalibrePapers(s, { calibre: ["u-new"] });
    expect(again.records[0].action).toBe("sent");
    expect(again.batch).toEqual([]);
    // A stale tick can't return it as a book either.
    expect((await calibreAction(s, new URLSearchParams([["do", "return"], ["record", "u-new"]]))).message).toBe("Returned 0 records to corpus-mcp as books. 1 record not returned: filing under way or done.");
    expect(calibreWorklist(s, { state: "sent" }).records.map((r) => r.calibre_uuid)).toEqual(["u-new"]);
    expect((await calibreAction(s, new URLSearchParams([["do", "return"], ["record", "u-wrong"], ["record", "u-late"]]))).message).toBe("Returned 2 records to corpus-mcp as books.");
    expect(calibreWorklist(s).returned).toBe(2);
  });

  it("files a confirmed DOI for one record, and keeps returned records as books", async () => {
    expect(await fileCalibrePapers(s, { calibre: ["u-late", "u-book"], doi: "10.1000/new.1" }).catch((e: Error) => e.message)).toContain("single");
    const confirmed = await fileCalibrePapers(s, { calibre: ["u-late"], doi: "10.1000/new.1" });
    expect(confirmed.records[0]).toMatchObject({ action: "add", doi: "10.1000/new.1" });
    const returned = await fileCalibrePapers(s, { calibre: ["u-book"], return_as_book: true, reason: "a monograph" });
    expect(returned.records[0].action).toBe("returned");
    expect(JSON.parse(filedFeed(s).body).returned).toEqual([{ calibre_uuid: "u-book", reason: "a monograph", decided_at: expect.any(String) }]);
    // Passed again without return_as_book: filed after all, with one answer for it.
    const again = await fileCalibrePapers(s, { calibre: ["u-book"] });
    expect(again.records.map((r) => r.action)).toEqual(["confirm"]);
    expect(JSON.parse(filedFeed(s).body).returned).toEqual([]);
  });
});

describe("filed", () => {
  beforeEach(async () => { await syncCandidates(s); });

  it("marks records filed once their Zotero item has an indexed PDF, and lists them for corpus-mcp", async () => {
    await fileCalibrePapers(s, { calibre: ["u-new", "u-zot"] });
    expect(reconcileCalibre(s)).toBe(1); // u-have, already in Zotero with its PDF
    // The agent made the calls: a new item carrying the UUID, and the matched item's PDF, both indexed.
    putItem("NEW00001", { title: "A New Paper on Work", doi: "10.1000/new.1", extra: "Citation Key: doe2021\nCalibre UUID: u-new" }, { sha: "sha-u-new" });
    putItem("ZNOPDF01", { title: "Matched Without PDF" }, { sha: "sha-differs" });
    expect(reconcileCalibre(s)).toBe(2);
    expect(reconcileCalibre(s)).toBe(0);
    const feed = JSON.parse(filedFeed(s).body) as { filed: Record<string, unknown>[] };
    expect(feed.filed).toEqual([
      { calibre_uuid: "u-have", zotero: { library: LIB, key: "HAVE0001" }, attachment: "PHAVE0001", sha256: "sha-u-have", calibre_sha256: "sha-u-have", indexed_at: "2026-12-07T00:00:00Z" },
      { calibre_uuid: "u-new", zotero: { library: LIB, key: "NEW00001" }, attachment: "PNEW00001", sha256: "sha-u-new", calibre_sha256: "sha-u-new", indexed_at: "2026-12-07T00:00:00Z" },
      { calibre_uuid: "u-zot", zotero: { library: LIB, key: "ZNOPDF01" }, attachment: "PZNOPDF01", sha256: "sha-differs", calibre_sha256: "sha-u-zot", indexed_at: "2026-12-07T00:00:00Z" },
    ]);
    expect(await intakePage(s)).toContain("From Calibre");
  });

  it("keeps filed records listed after corpus-mcp stops listing them", async () => {
    reconcileCalibre(s);
    feedEtag = '"v2"';
    FEED.splice(3, 1);
    await syncCandidates(s);
    expect(JSON.parse(filedFeed(s).body).filed.map((f: { calibre_uuid: string }) => f.calibre_uuid)).toEqual(["u-have"]);
  });
});
