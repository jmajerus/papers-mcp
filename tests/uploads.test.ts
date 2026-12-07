import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { openData, openIndex } from "../src/db.js";
import { sha256 } from "../src/indexer.js";
import { intakePage, intakeWorklist } from "../src/intake.js";
import type { Stores } from "../src/papers.js";
import { stopPdfWorkers } from "../src/pdf.js";
import { serveHttp } from "../src/server.js";
import { fileUploads, identifiersIn, scanUploads, searchQueries, titleOnPage, uploadWorklist } from "../src/uploads.js";
import { makePdf, prose } from "./fixtures.js";

/** The upload-paper folder (src/uploads.ts): real PDFs in a temporary folder, Crossref stubbed. */

const LIB = "users/827407";
let dir: string;
let s: Stores;
const servers: http.Server[] = [];
const crossref: Record<string, unknown> = {
  "10.1000/work.7": { DOI: "10.1000/work.7", title: ["Occupational Mobility and Meaning"], author: [{ family: "Doe", given: "Ann" }], issued: { "date-parts": [[2021]] }, type: "journal-article" },
  "10.1000/have.1": { DOI: "10.1000/have.1", title: ["Already Here Without a File"], issued: { "date-parts": [[2019]] }, type: "journal-article" },
  "10.1000/elsewhere": { DOI: "10.1000/elsewhere", title: ["A Different Study Altogether"], issued: { "date-parts": [[2018]] }, type: "journal-article" },
  "10.1000/misread.2": { DOI: "10.1000/misread.2", title: ["Some Other Paper Entirely"], issued: { "date-parts": [[2017]] }, type: "journal-article" },
  "10.1000/monograph": { DOI: "10.1000/monograph", title: ["Labour Mobility Explained"], issued: { "date-parts": [[2016]] }, type: "book" },
};
const ARXIV_FEED = `<feed><entry><id>http://arxiv.org/abs/hep-th/9901001v1</id><published>1999-01-01T00:00:00Z</published>
  <title>Strings Without End</title><author><name>Ann Doe</name></author></entry></feed>`;

/** A PDF in the folder, dated two minutes ago so the scan takes it as settled. */
function put(name: string, pages: string[][], options: { head?: string } = {}): string {
  const bytes = makePdf(pages, options);
  const path = join(dir, name);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, bytes);
  const past = new Date(Date.now() - 120_000);
  utimesSync(path, past, past);
  return sha256(bytes);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "papers-uploads-"));
  s = {
    db: openIndex(":memory:"), data: openData(":memory:"),
    config: loadConfig({ PAPERS_ZOTERO_LIBRARY: LIB, PAPERS_UPLOAD_DIR: dir, PAPERS_SELF_URL: "http://papers.test:8000", PAPERS_QUOTE_MCP_URL: "off", PAPERS_CORPUS_URL: "off" }),
  };
  vi.stubGlobal("fetch", async (input: URL | string) => {
    const url = new URL(String(input));
    if (url.host === "export.arxiv.org") return new Response(url.searchParams.get("id_list") === "hep-th/9901001" ? ARXIV_FEED : "<feed></feed>");
    if (url.host === "api.crossref.org") {
      if (url.pathname === "/works") return new Response(JSON.stringify({ message: { items: [{ DOI: "10.5/cand", title: ["A Candidate"], type: "journal-article", score: 40 }] } }));
      const w = crossref[decodeURIComponent(url.pathname.replace("/works/", ""))];
      return w ? new Response(JSON.stringify({ message: w })) : new Response("", { status: 404 });
    }
    return new Response("", { status: 404 });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

afterAll(async () => {
  stopPdfWorkers();
  for (const server of servers) await new Promise((r) => server.close(r));
});

describe("reading identifiers", () => {
  it("finds DOIs and arXiv ids with their pages, joining a DOI broken across a line", () => {
    expect(identifiersIn([
      { page: 1, text: "Journal of Work 12 (2021). https://doi.org/10.1000/WORK.7." },
      { page: 2, text: "Preprint: arXiv:2101.00001v2 and doi:10.1000/split-\nend here" },
    ])).toEqual({ dois: [{ doi: "10.1000/work.7", page: 1 }, { doi: "10.1000/splitend", page: 2 }], arxiv: [{ id: "2101.00001", page: 2 }] });
    expect(identifiersIn([{ page: 1, text: "arXiv:hep-th/9901001v1 [hep-th] and arXiv:math.AG/0101001" }]).arxiv)
      .toEqual([{ id: "hep-th/9901001", page: 1 }, { id: "math.AG/0101001", page: 1 }]);
    // A DOI that ends a line isn't run into the next line's first word.
    expect(identifiersIn([{ page: 1, text: "https://doi.org/10.1000/have.1\nThe social meaning" }]).dois).toEqual([{ doi: "10.1000/have.1", page: 1 }]);
  });

  it("searches by a file name that reads like a citation, then by the first page's opening lines", () => {
    const first_page = "PHILOSOPHY AND THE\nHUMAN SCIENCES\n2\nCHARLES TAYLOR\n}Jro/cssor o/ Philosophy ,md Pohtic,d Scil.'nce";
    const [named, opening] = searchQueries({ path: "sub/Charles Taylor — What's Wrong with Negative Liberty.pdf", first_page });
    expect(named).toBe("Charles Taylor What's Wrong with Negative Liberty");
    expect(opening).toMatch(/^PHILOSOPHY AND THE HUMAN SCIENCES CHARLES TAYLOR/);
    expect(searchQueries({ path: "scan_0042.PDF", first_page: "A Title\nhttps://example.org" })).toEqual(["A Title"]);
  });

  it("checks a title against the first page", () => {
    expect(titleOnPage("Occupational Mobility and Meaning", "OCCUPATIONAL MOBILITY AND MEANING\nAnn Doe")).toBe(true);
    expect(titleOnPage("A Different Study Altogether", "Occupational Mobility and Meaning")).toBe(false);
  });
});

describe("the folder", () => {
  it("scans new PDFs once, files them in batches, and leaves the rest to a person", async () => {
    const shaNew = put("mobility.pdf", [["Occupational Mobility and Meaning", "Ann Doe. doi:10.1000/work.7", prose(1)], [prose(2)]]);
    const shaHave = put("sub/have.pdf", [["Already Here Without a File", "https://doi.org/10.1000/have.1", prose(3)]]);
    put("wrong.pdf", [["My Own Title Here For This", "We build on doi:10.1000/elsewhere", prose(4)]]);
    put("none.pdf", [["A Paper Without Any Identifier At All", prose(5)]]);
    writeFileSync(join(dir, "notes.txt"), "not a pdf");
    s.db.prepare("INSERT INTO items (key, version, item_type, title, doi, citekey, data) VALUES ('HAVE0001', 1, 'journalArticle', 'Already Here Without a File', '10.1000/have.1', 'have2019', '{}')").run();

    expect(await scanUploads(s)).toEqual({ scanned: 4 });
    expect(await scanUploads(s)).toEqual({ scanned: 0 });
    const states = Object.fromEntries(uploadWorklist(s).files.map((f) => [f.path, f.state]));
    expect(states).toEqual({ "mobility.pdf": "add", "sub/have.pdf": "attach", "wrong.pdf": "add", "none.pdf": "match" });

    const out = await fileUploads(s, { files: ["mobility.pdf", shaHave, "wrong.pdf", "none.pdf"] }, "owner@example.org");
    expect(Object.fromEntries(out.files.map((f) => [f.path, f.action]))).toEqual({ "mobility.pdf": "add", "sub/have.pdf": "attach", "wrong.pdf": "confirm", "none.pdf": "confirm" });
    expect(out.batch.find((b) => b.path === "mobility.pdf")!.calls).toEqual([
      { tool: "zotero_add_item", arguments: { source: "10.1000/work.7", source_type: "doi", collections: ["Papers MCP/Staging"], create_missing_collections: true, if_exists: "file", attach_mode: "none" } },
      { tool: "zotero_attach_file", arguments: { item_key: "<the key zotero_add_item returned>", url: `http://papers.test:8000/api/uploads/${shaNew}.pdf` } },
    ]);
    expect(out.batch.find((b) => b.path === "sub/have.pdf")!.calls).toEqual([
      { tool: "zotero_attach_file", arguments: { item_key: "HAVE0001", url: `http://papers.test:8000/api/uploads/${shaHave}.pdf` } },
    ]);
    expect(out.files.find((f) => f.path === "wrong.pdf")!.candidates).toEqual(expect.arrayContaining([expect.objectContaining({ doi: "10.1000/elsewhere" })]));
    expect((await intakeWorklist(s, {}, false)).lookups.items).toEqual([]);

    // Filed: this very file is an indexed Zotero PDF now.
    s.db.prepare("INSERT INTO items (key, version, item_type, title, doi, data) VALUES ('NEW00001', 1, 'journalArticle', 'Occupational Mobility and Meaning', '10.1000/work.7', '{}')").run();
    s.db.prepare("INSERT INTO attachments (key, version, parent_key, content_type, link_mode) VALUES ('PNEW0001', 1, 'NEW00001', 'application/pdf', 'imported_file')").run();
    s.db.prepare("INSERT INTO files (attachment_key, status, page_count, checked_at, sha256) VALUES ('PNEW0001', 'indexed', 2, 't', ?)").run(shaNew);
    expect(uploadWorklist(s, { state: "filed" }).files.map((f) => f.path)).toEqual(["mobility.pdf"]);
    expect(await intakePage(s)).toContain("Filed: clear from the folder");

    await fileUploads(s, { files: ["none.pdf"], skip: true });
    expect(uploadWorklist(s, { state: "skipped" }).files.map((f) => f.path)).toEqual(["none.pdf"]);
    rmSync(join(dir, "none.pdf"));
    await scanUploads(s);
    expect(uploadWorklist(s).total).toBe(3);
  });

  it("matches arXiv papers in Zotero, checks the title before attaching, and lets the owner's folder decide paper or book", async () => {
    s.db.prepare("INSERT INTO items (key, version, item_type, title, data) VALUES ('ARX00001', 1, 'preprint', 'Strings Without End', ?)")
      .run(JSON.stringify({ url: "https://arxiv.org/abs/hep-th/9901001" }));
    s.db.prepare("INSERT INTO items (key, version, item_type, title, doi, data) VALUES ('MIS00001', 1, 'journalArticle', 'Some Other Paper Entirely', '10.1000/misread.2', '{}')").run();
    put("strings.pdf", [["Strings Without End", "arXiv:hep-th/9901001v1", prose(8)]]);
    put("misread.pdf", [["The Paper Actually In This File", "doi:10.1000/misread.2", prose(9)]]);
    put("monograph.pdf", [["Labour Mobility Explained", "doi:10.1000/monograph", prose(10)]]);
    await scanUploads(s);
    expect(Object.fromEntries(uploadWorklist(s).files.map((f) => [f.path, f.state]))).toEqual({ "misread.pdf": "attach", "monograph.pdf": "add", "strings.pdf": "attach" });
    const out = await fileUploads(s, { files: ["strings.pdf", "misread.pdf", "monograph.pdf"] });
    expect(Object.fromEntries(out.files.map((f) => [f.path, f.action]))).toEqual({ "strings.pdf": "attach", "misread.pdf": "confirm", "monograph.pdf": "add" });
    expect(out.batch.find((b) => b.path === "strings.pdf")!.calls[0].arguments.item_key).toBe("ARX00001");
    expect(out.batch.some((b) => b.path === "misread.pdf")).toBe(false);
  });

  it("forgets what it listed when the folder is turned off", async () => {
    put("one.pdf", [["One Paper", prose(11)]]);
    await scanUploads(s);
    expect(uploadWorklist(s).total).toBe(1);
    s.config = { ...s.config, uploadDir: null };
    await scanUploads(s);
    expect(uploadWorklist(s).total).toBe(0);
  });

  it("serves a file to zotero-mcp by its hash, on the LAN only", async () => {
    const sha = put("served.pdf", [["A Served Paper", prose(6)]]);
    await scanUploads(s);
    const server = await serveHttp(s, { host: "127.0.0.1", port: 0 });
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    vi.unstubAllGlobals();
    const res = await fetch(`${base}/api/uploads/${sha}.pdf`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(sha256(new Uint8Array(await res.arrayBuffer()))).toBe(sha);
    expect((await fetch(`${base}/api/uploads/${"0".repeat(64)}.pdf`)).status).toBe(404);
    expect((await fetch(`${base}/api/uploads/..%2Fetc.pdf`)).status).toBe(404);
  });

  it("waits for a file still being copied in, and says when the folder isn't there", async () => {
    put("settled.pdf", [["Occupational Mobility and Meaning", "doi:10.1000/work.7", prose(12)]]);
    writeFileSync(join(dir, "fresh.pdf"), makePdf([["Fresh", prose(7)]]));
    expect(await scanUploads(s)).toEqual({ scanned: 1 });
    const root = s.config.uploadDir;
    s.config = { ...s.config, uploadDir: join(dir, "missing") };
    expect((await scanUploads(s)).error).toContain("isn't mounted");
    // The last scan's rows stay, but nothing is offered for filing while the folder is away.
    expect(await intakePage(s)).toContain("Not scanned:");
    await expect(fileUploads(s, { files: ["settled.pdf"] })).rejects.toThrow("can't be read now");
    s.config = { ...s.config, uploadDir: root };
    await scanUploads(s);
    expect((await fileUploads(s, { files: ["settled.pdf"] })).files[0].action).toBe("add");
  });

  it("gives the same calls when a prepared file is filed again", async () => {
    put("again.pdf", [["Occupational Mobility and Meaning", "doi:10.1000/work.7", prose(13)]]);
    await scanUploads(s);
    const first = await fileUploads(s, { files: ["again.pdf"] });
    const second = await fileUploads(s, { files: ["again.pdf"] });
    expect(second.files[0].action).toBe("prepared");
    expect(second.batch).toEqual(first.batch);
  });

  it("never files a short PDF by the DOI on its last page", async () => {
    put("short.pdf", [["Occupational Mobility and Meaning", prose(14)], ["References", "doi:10.1000/work.7"]]);
    put("single.pdf", [["Occupational Mobility and Meaning", "doi:10.1000/work.7", prose(15)]]);
    await scanUploads(s);
    expect(Object.fromEntries(uploadWorklist(s).files.map((f) => [f.path, f.state]))).toEqual({ "short.pdf": "match", "single.pdf": "add" });
  });
});
