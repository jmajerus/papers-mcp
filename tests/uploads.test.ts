import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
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
import { fileUploads, identifiersIn, scanUploads, searchQueries, titleOnPage, uploadName, uploadWorklist } from "../src/uploads.js";
import { uploadAction, uploadSection } from "../src/web/intakeForms.js";
import { ToolRefused, type ZoteroCaller, setZoteroConnector } from "../src/zoteroMcp.js";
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
  setZoteroConnector(null);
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
      { tool: "zotero_attach_file", arguments: { item_key: "<the key zotero_add_item returned>", url: `http://papers.test:8000/api/uploads/${shaNew}.pdf`, filename: "Doe - 2021 - Occupational Mobility and Meaning.pdf" } },
      { tool: "zotero_update_item", arguments: { item_key: "<the key zotero_add_item returned>", fields: { citation_key: "doe2021occupational" } }, when: "added" },
    ]);
    expect(out.batch.find((b) => b.path === "sub/have.pdf")!.calls).toEqual([
      { tool: "zotero_attach_file", arguments: { item_key: "HAVE0001", url: `http://papers.test:8000/api/uploads/${shaHave}.pdf`, filename: "Already Here Without a File.pdf" } },
    ]);
    expect(out.files.find((f) => f.path === "wrong.pdf")!.candidates).toEqual(expect.arrayContaining([expect.objectContaining({ doi: "10.1000/elsewhere" })]));
    expect((await intakeWorklist(s, {}, false)).lookups.items).toEqual([]);

    // Filed: this very file is an indexed Zotero PDF now.
    s.db.prepare("INSERT INTO items (key, version, item_type, title, doi, data) VALUES ('NEW00001', 1, 'journalArticle', 'Occupational Mobility and Meaning', '10.1000/work.7', '{}')").run();
    s.db.prepare("INSERT INTO attachments (key, version, parent_key, content_type, link_mode) VALUES ('PNEW0001', 1, 'NEW00001', 'application/pdf', 'imported_file')").run();
    s.db.prepare("INSERT INTO files (attachment_key, status, page_count, checked_at, sha256) VALUES ('PNEW0001', 'indexed', 2, 't', ?)").run(shaNew);
    expect(uploadWorklist(s, { state: "filed" }).files.map((f) => f.path)).toEqual(["mobility.pdf"]);
    expect(uploadSection(s)).toContain("Filed: clear these from the folder");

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

/**
 * zotero-mcp stood in for: it records each call, and add_item reports a new key. fail names a call's error: one
 * starting "Error" is zotero-mcp refusing the call; any other is the call cut off on the way.
 */
function fakeZotero(fail: (tool: string, n: number) => string | null = () => null) {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  setZoteroConnector(async () => ({
    async call(tool, args) {
      calls.push({ tool, args });
      const error = fail(tool, calls.length);
      if (error) throw /^Error/.test(error) ? new ToolRefused(error) : new Error(error);
      return tool === "zotero_add_item" ? "Added **Occupational Mobility and Meaning**\n\nItem key: `NEWKEY01`\n" : "Attached.";
    },
    async close() {},
  }) satisfies ZoteroCaller);
  return calls;
}

describe("filing from the intake page", () => {
  it("looks a file up first, then files it through zotero-mcp, and resumes a filing that stopped", async () => {
    const sha = put("mobility.pdf", [["Occupational Mobility and Meaning", "doi:10.1000/work.7", prose(16)]]);
    await scanUploads(s);
    let attachFails = true;
    const calls = fakeZotero((tool) => (tool === "zotero_attach_file" && attachFails ? "Error: the download timed out" : null));

    // Not looked up yet: File only looks it up, so the person sees what filing would do first.
    const first = await uploadAction(s, new URLSearchParams([["do", "file"], ["file", sha]]));
    expect(first.message).toContain("1 ready to add");
    expect(first.message).toContain("press File again");
    expect(calls).toEqual([]);
    expect(uploadSection(s)).toContain("Adds <strong>Occupational Mobility and Meaning</strong>");

    // The attach fails: the item was added, so the retry attaches to it instead of adding it again.
    const second = await uploadAction(s, new URLSearchParams([["do", "file"], ["file", sha]]));
    expect(second.message).toContain("stopped: Error: the download timed out");
    expect(uploadWorklist(s).files[0].filing).toMatchObject({ does: "attach", paper: "NEWKEY01" });
    expect(uploadWorklist(s).files[0].state).toBe("prepared");
    attachFails = false;
    const third = await uploadAction(s, new URLSearchParams([["do", "file"], ["file", sha]]));
    expect(third.sync).toBe(true);
    expect(calls.map((c) => c.tool)).toEqual(["zotero_add_item", "zotero_attach_file", "zotero_attach_file", "zotero_update_item"]);
    expect(calls[2].args).toEqual({ item_key: "NEWKEY01", url: `http://papers.test:8000/api/uploads/${sha}.pdf`, filename: "Doe - 2021 - Occupational Mobility and Meaning.pdf" });
    expect(uploadWorklist(s).files[0]).toMatchObject({ state: "sent", filing: { paper: "NEWKEY01", does: "sent" } });
    // Filing it again does nothing more, from the page or from an agent.
    await uploadAction(s, new URLSearchParams([["do", "file"], ["file", sha]]));
    expect(calls).toHaveLength(4);
    const agent = await fileUploads(s, { files: [sha] });
    expect(agent.files[0].action).toBe("sent");
    expect(agent.batch).toEqual([]);
    expect(uploadWorklist(s).files[0].state).toBe("sent");
  });

  it("makes a filing's calls once when File is pressed twice at the same time", async () => {
    const sha = put("twice.pdf", [["Occupational Mobility and Meaning", "doi:10.1000/work.7", prose(21)]]);
    await scanUploads(s);
    await fileUploads(s, { files: [sha] });
    const calls: string[] = [];
    setZoteroConnector(async () => ({
      async call(tool) { calls.push(tool); await new Promise((r) => setTimeout(r, 20)); return tool === "zotero_add_item" ? "Item key: `NEWKEY03`" : "Done."; },
      async close() {},
    }));
    const press = () => uploadAction(s, new URLSearchParams([["do", "file"], ["file", sha]]));
    const [a, b] = await Promise.all([press(), press()]);
    expect(calls).toEqual(["zotero_add_item", "zotero_attach_file", "zotero_update_item"]);
    expect([a.message, b.message].join(" ")).toContain("Being filed by another press already.");
    expect(uploadWorklist(s).files[0].state).toBe("sent");
  });

  it("leaves a filing cut off mid-call to a person, who retries it or marks it sent", async () => {
    const sha = put("cut.pdf", [["Occupational Mobility and Meaning", "doi:10.1000/work.7", prose(22)]]);
    await scanUploads(s);
    await fileUploads(s, { files: [sha] });
    let cut = true;
    const calls = fakeZotero((tool) => (tool === "zotero_attach_file" && cut ? "socket hang up" : null));
    const press = (action: string) => uploadAction(s, new URLSearchParams([["do", action], ["file", sha]]));

    expect((await press("file")).message).toContain("it may have been made");
    expect(uploadWorklist(s).files[0]).toMatchObject({ state: "stalled", filing: { does: "stalled", next: "zotero_attach_file", paper: "NEWKEY01" } });
    expect(uploadSection(s)).toContain("Cut off mid-send: check Zotero");
    // Nothing retries it on its own: not File, not an agent, not Skip.
    expect((await press("file")).message).toContain("cut off mid-send (check Zotero)");
    expect((await fileUploads(s, { files: [sha] })).files[0].action).toBe("stalled");
    expect((await press("skip")).message).toContain("1 file not skipped");
    expect(calls.map((c) => c.tool)).toEqual(["zotero_add_item", "zotero_attach_file"]);

    // The person found no PDF in Zotero: Retry makes the attach again, to the item already added.
    cut = false;
    expect((await press("retry")).message).toContain("Sent 1 filing");
    expect(calls.slice(2).map((c) => c.tool)).toEqual(["zotero_attach_file", "zotero_update_item"]);
    expect(calls[3].args).toMatchObject({ item_key: "NEWKEY01" });
    expect(uploadWorklist(s).files[0].state).toBe("sent");
  });

  it("treats a claim left by a stopped server as cut off, which a person can mark sent", async () => {
    const sha = put("stuck.pdf", [["Occupational Mobility and Meaning", "doi:10.1000/work.7", prose(23)]]);
    await scanUploads(s);
    await fileUploads(s, { files: [sha] });
    const calls = fakeZotero();
    s.data.prepare("UPDATE intake SET status = 'sending', updated_at = ? WHERE ident = ?").run(new Date().toISOString(), `upload:${sha}`);
    expect(uploadWorklist(s).files[0].state).toBe("sending");
    expect((await fileUploads(s, { files: [sha] })).files[0].action).toBe("sending");
    s.data.prepare("UPDATE intake SET updated_at = ? WHERE ident = ?").run(new Date(Date.now() - 16 * 60_000).toISOString(), `upload:${sha}`);
    expect(uploadWorklist(s).files[0].state).toBe("stalled");
    expect((await uploadAction(s, new URLSearchParams([["do", "file"], ["file", sha]]))).message).toContain("check Zotero");
    expect((await uploadAction(s, new URLSearchParams([["do", "marksent"], ["file", sha]]))).message).toContain("Marked 1 filing as sent");
    expect(uploadWorklist(s).files[0].state).toBe("sent");
    expect(calls).toEqual([]);
  });

  it("leaves a paper already in Zotero its own citekey", async () => {
    const sha = put("again.pdf", [["Occupational Mobility and Meaning", "doi:10.1000/work.7", prose(24)]]);
    await scanUploads(s);
    await fileUploads(s, { files: [sha] });
    const calls: string[] = [];
    setZoteroConnector(async () => ({
      async call(tool) { calls.push(tool); return tool === "zotero_add_item" ? "Already in library: **Occupational Mobility and Meaning**\n\nItem key: `OLDKEY01`" : "Attached."; },
      async close() {},
    }));
    expect((await uploadAction(s, new URLSearchParams([["do", "file"], ["file", sha]]))).message).toContain("Sent 1 filing");
    expect(calls).toEqual(["zotero_add_item", "zotero_attach_file"]);
  });

  it("files a picked candidate in the same press, ticked or not", async () => {
    const sha = put("unnamed.pdf", [["Some Title Not Found Anywhere", prose(17)]]);
    await scanUploads(s);
    await fileUploads(s, { files: [sha] });
    expect(uploadWorklist(s).files[0].state).toBe("confirm");
    const calls = fakeZotero();
    const out = await uploadAction(s, new URLSearchParams([["do", "file"], [`doi:${sha}`, "10.1000/work.7"]]));
    expect(out.message).toContain("Sent 1 filing");
    expect(calls.map((c) => c.tool)).toEqual(["zotero_add_item", "zotero_attach_file", "zotero_update_item"]);
    expect(calls[0].args).toMatchObject({ source: "10.1000/work.7", source_type: "doi" });
  });

  it("takes form posts from its own page only, and shows what was done", async () => {
    const sha = put("skip.pdf", [["A Paper To Skip", prose(18)]]);
    await scanUploads(s);
    const server = await serveHttp(s, { host: "127.0.0.1", port: 0 });
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    vi.unstubAllGlobals();
    const body = new URLSearchParams([["do", "skip"], ["file", sha]]);
    expect((await fetch(`${base}/admin/intake/uploads`, { method: "POST", body, headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    const res = await fetch(`${base}/admin/intake/uploads`, { method: "POST", body, headers: { "sec-fetch-site": "same-origin" }, redirect: "manual" });
    expect(res.status).toBe(303);
    const page = await fetch(new URL(res.headers.get("location")!, base));
    expect(page.headers.get("content-security-policy")).toContain("script-src 'sha256-");
    expect(await page.text()).toContain("Skipped 1 file.");
    expect(await (await fetch(`${base}/admin/intake?done=forged`)).text()).not.toContain('<p class="notice">');
  });
});

describe("uploading from the browser", () => {
  it("finds the same file in the folder before a scan has, and never lets two uploads take one name", async () => {
    const server = await serveHttp(s, { host: "127.0.0.1", port: 0 });
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const pdf = makePdf([["Occupational Mobility and Meaning", prose(24)]]);
    writeFileSync(join(dir, "copied in.pdf"), pdf);
    vi.unstubAllGlobals();
    const post = (name: string, body: Uint8Array) => fetch(`${base}/admin/intake/uploads/file?name=${encodeURIComponent(name)}`,
      { method: "POST", body: Buffer.from(body), headers: { "content-type": "application/pdf", "sec-fetch-site": "same-origin" } }).then((r) => r.json() as Promise<{ message: string }>);
    expect((await post("again.pdf", pdf)).message).toBe("again.pdf is in the folder already, as copied in.pdf.");
    const [x, y] = await Promise.all([post("Same.pdf", makePdf([["First Of Two", prose(25)]])), post("Same.pdf", makePdf([["Second Of Two", prose(26)]]))]);
    expect([x.message, y.message].sort()).toEqual(["Uploaded Same (2).pdf.", "Uploaded Same.pdf."]);
    expect(readdirSync(dir).sort()).toEqual(["Same (2).pdf", "Same.pdf", "copied in.pdf"]);
  });

  it("makes a browser's file name safe for the folder", () => {
    expect(uploadName("C:\\Users\\me\\Taylor — Negative Liberty.PDF")).toBe("Taylor — Negative Liberty.pdf");
    expect(uploadName("../../etc/passwd")).toBe("passwd.pdf");
    expect(uploadName(".hidden.pdf")).toBe("hidden.pdf");
    expect(uploadName("#draft")).toBe("draft.pdf");
    expect(uploadName("")).toBe("upload.pdf");
  });

  it("saves a PDF into the folder and lists it at once; not twice, and nothing that isn't a PDF", async () => {
    const server = await serveHttp(s, { host: "127.0.0.1", port: 0 });
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    vi.unstubAllGlobals();
    const pdf = makePdf([["Occupational Mobility and Meaning", "doi:10.1000/work.7", prose(19)]]);
    const post = (name: string, body: Uint8Array | string, then?: string, site = "same-origin") =>
      fetch(`${base}/admin/intake/uploads/file?name=${encodeURIComponent(name)}${then ? `&then=${then}` : ""}`, { method: "POST", body: typeof body === "string" ? body : Buffer.from(body), headers: { "content-type": "application/pdf", "sec-fetch-site": site } });

    expect((await post("x.pdf", pdf, undefined, "cross-site")).status).toBe(403);
    const first = await post("Mobility.pdf", pdf);
    const a = (await first.json()) as { ok: boolean; message: string; token: string };
    expect(a).toMatchObject({ ok: true, message: "Uploaded Mobility.pdf." });
    expect(uploadWorklist(s).files.map((f) => [f.path, f.state])).toEqual([["Mobility.pdf", "add"]]);

    const again = (await (await post("copy.pdf", pdf, a.token)).json()) as { message: string; token: string };
    expect(again).toMatchObject({ message: "copy.pdf is in the folder already, as Mobility.pdf.", token: a.token });
    const bad = await post("notes.pdf", "just text", a.token);
    expect(bad.status).toBe(422);
    expect(readdirSync(dir)).toEqual(["Mobility.pdf"]);

    const other = makePdf([["Another Paper Entirely", prose(20)]]);
    expect(((await (await post("Mobility.pdf", other)).json()) as { message: string }).message).toBe("Uploaded Mobility (2).pdf.");
    expect(existsSync(join(dir, "Mobility (2).pdf"))).toBe(true);

    const page = await (await fetch(`${base}/admin/upload?done=${a.token}`)).text();
    expect(page).toContain("Uploaded Mobility.pdf. copy.pdf is in the folder already, as Mobility.pdf. notes.pdf isn&#39;t a PDF.");
  });
});
