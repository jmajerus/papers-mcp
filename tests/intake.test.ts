import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { openData, openIndex } from "../src/db.js";
import { filePaper, identifyPaper, intakePage, intakeWorklist } from "../src/intake.js";
import { normalizeArxiv, normalizeDoi, parseIdentifier } from "../src/lookup.js";
import type { Stores } from "../src/papers.js";

/** Intake against stand-ins for Crossref, OpenAlex, arXiv, and PubMed (a stubbed fetch); Zotero's items are put in the index directly. */

const crossref: Record<string, unknown> = {
  "10.1000/new.1": { DOI: "10.1000/new.1", title: ["A New Paper"], author: [{ family: "Doe", given: "Ann" }], issued: { "date-parts": [[2021]] }, "container-title": ["Journal of Tests"], type: "journal-article" },
  "10.1000/book.1": { DOI: "10.1000/book.1", title: ["A Book"], issued: { "date-parts": [[2020]] }, type: "book" },
  "10.1000/have.1": { DOI: "10.1000/have.1", title: ["Already Here"], issued: { "date-parts": [[2019]] }, type: "journal-article" },
  "10.2000/pub.1": { DOI: "10.2000/pub.1", title: ["Published Version"], issued: { "date-parts": [[2022]] }, type: "journal-article" },
};
const oa: Record<string, boolean> = { "10.1000/new.1": true, "10.1000/have.1": true, "10.1000/nopdf.2": false, "10.2000/pub.1": false };
const requests: string[] = [];

function respond(url: URL): { status: number; body: string } {
  const json = (v: unknown) => ({ status: 200, body: JSON.stringify(v) });
  if (url.host === "api.crossref.org") {
    if (url.pathname === "/works") {
      return json({ message: { items: [{ ...crossref["10.1000/new.1"] as object, score: 87.31 }, { DOI: "10.9/other", title: ["Something Else"], type: "journal-article", score: 20 }] } });
    }
    const w = crossref[decodeURIComponent(url.pathname.replace("/works/", ""))];
    return w ? json({ message: w }) : { status: 404, body: "" };
  }
  if (url.host === "api.openalex.org") {
    const work = (doi: string) => ({
      doi: `https://doi.org/${doi}`, open_access: { is_oa: oa[doi], oa_status: oa[doi] ? "green" : "closed" },
      best_oa_location: oa[doi] ? { pdf_url: `https://repo.example/${doi}.pdf`, landing_page_url: null, license: "cc-by", version: "acceptedVersion" } : null,
    });
    if (url.pathname === "/works") {
      const dois = url.searchParams.get("filter")!.replace(/^doi:/, "").toLowerCase().split("|");
      return json({ results: dois.filter((d) => d in oa).map(work) });
    }
    const doi = decodeURIComponent(url.pathname.replace("/works/doi:", ""));
    return doi in oa ? json(work(doi)) : { status: 404, body: "" };
  }
  if (url.host === "export.arxiv.org") {
    const id = url.searchParams.get("id_list");
    if (id !== "2101.00001") return { status: 200, body: "<feed></feed>" };
    return { status: 200, body: `<feed><entry><id>http://arxiv.org/abs/2101.00001v2</id><published>2021-01-01T00:00:00Z</published>
      <title>A Preprint &amp; More</title><author><name>Ann Doe</name></author><author><name>Bo Roe</name></author>
      <arxiv:doi xmlns:arxiv="http://arxiv.org/schemas/atom">10.2000/pub.1</arxiv:doi></entry></feed>` };
  }
  if (url.host === "eutils.ncbi.nlm.nih.gov") {
    const id = url.searchParams.get("id")!;
    return json({ result: { [id]: id === "12345" ? { title: "A PubMed Paper.", authors: [{ name: "Roe B" }], pubdate: "2018 Mar", fulljournalname: "Med J", articleids: [] } : { error: "cannot get document summary" } } });
  }
  return { status: 500, body: "" };
}

let s: Stores;

function putItem(key: string, d: { title: string; doi?: string; year?: number; itemType?: string; extra?: string }, pdf?: boolean) {
  const data = { key, itemType: d.itemType ?? "journalArticle", title: d.title, DOI: d.doi ?? "", extra: d.extra ?? "" };
  s.db.prepare("INSERT INTO items (key, version, item_type, title, year, doi, citekey, data) VALUES (?, 1, ?, ?, ?, ?, ?, ?)")
    .run(key, data.itemType, d.title, d.year ?? 2020, d.doi ?? null, `cite${key.toLowerCase()}`, JSON.stringify(data));
  if (pdf) s.db.prepare("INSERT INTO attachments (key, version, parent_key, content_type, link_mode) VALUES (?, 1, ?, 'application/pdf', 'imported_file')").run(`A${key.slice(1)}`, key);
}

beforeEach(() => {
  requests.length = 0;
  vi.stubGlobal("fetch", async (input: URL | string) => {
    const url = new URL(String(input));
    requests.push(url.toString());
    const r = respond(url);
    return new Response(r.body, { status: r.status });
  });
  s = { db: openIndex(":memory:"), data: openData(":memory:"), config: loadConfig({}) };
  putItem("IHAVEPDF", { title: "Has a PDF", doi: "10.1000/haspdf.1" }, true);
  putItem("INOPDF01", { title: "Already Here", doi: "https://doi.org/10.1000/HAVE.1" });
  putItem("INOPDF02", { title: "No Free Copy", extra: "DOI: 10.1000/nopdf.2" });
  s.db.prepare("UPDATE items SET doi = '10.1000/nopdf.2' WHERE key = 'INOPDF02'").run();
  putItem("INODOI03", { title: "No DOI" });
});

afterEach(() => vi.unstubAllGlobals());

describe("identifiers", () => {
  it("tells DOIs, arXiv ids, PMIDs, and references apart", () => {
    expect(parseIdentifier("https://doi.org/10.1145/3708319")).toEqual({ kind: "doi", doi: "10.1145/3708319" });
    expect(parseIdentifier("doi:10.1000/x.1.")).toEqual({ kind: "doi", doi: "10.1000/x.1" });
    expect(parseIdentifier("arXiv:2101.00001v3")).toEqual({ kind: "arxiv", arxiv: "2101.00001" });
    expect(parseIdentifier("https://arxiv.org/pdf/hep-th/9901001v1.pdf")).toEqual({ kind: "arxiv", arxiv: "hep-th/9901001" });
    expect(parseIdentifier("10.48550/arXiv.2101.00001")).toEqual({ kind: "arxiv", arxiv: "2101.00001" });
    expect(parseIdentifier("hep-th/9901001v2")).toEqual({ kind: "arxiv", arxiv: "hep-th/9901001" });
    expect(parseIdentifier("PMID: 12345")).toEqual({ kind: "pmid", pmid: "12345" });
    expect(parseIdentifier("https://pubmed.ncbi.nlm.nih.gov/12345/")).toEqual({ kind: "pmid", pmid: "12345" });
    expect(parseIdentifier("Doe, A. (2021). A new paper. Journal of Tests, 1, 1-10. doi:10.1000/new.1").kind).toBe("reference");
    expect(normalizeDoi("https://doi.org/10.1000%2Fa%3Ab")).toBe("10.1000/a:b");
    expect(normalizeArxiv("not an id")).toBeNull();
  });
});

describe("identify_paper", () => {
  it("looks a DOI up, with its free copy, and records nothing", async () => {
    const r = await identifyPaper(s, "10.1000/new.1");
    expect(r.metadata).toMatchObject({ title: "A New Paper", authors: ["Doe, Ann"], year: 2021, venue: "Journal of Tests", item_type: "journalArticle" });
    expect(r.in_library).toBeNull();
    expect(r.open_access).toMatchObject({ available: true, pdf_url: "https://repo.example/10.1000/new.1.pdf", source: "OpenAlex" });
    expect(r.next).toMatch(/free PDF/);
    expect(s.data.prepare("SELECT COUNT(*) FROM intake").pluck().get()).toBe(0);
  });

  it("finds a paper already in Zotero, whatever case or form its DOI has there", async () => {
    const r = await identifyPaper(s, "10.1000/have.1");
    expect(r.in_library).toMatchObject({ paper: "INOPDF01", pdfs: [] });
    expect(r.next).toMatch(/without a PDF, and a free copy exists/);
  });

  it("gives candidates for a reference and keeps it for a person to confirm", async () => {
    const r = await identifyPaper(s, "Doe 2021 A new paper Journal of Tests");
    expect(r.candidates?.[0]).toMatchObject({ doi: "10.1000/new.1", score: 87.3 });
    expect(s.data.prepare("SELECT status FROM intake").pluck().get()).toBe("confirm");
  });

  it("records an identifier with no record", async () => {
    const r = await identifyPaper(s, "10.1000/nothing");
    expect(r.metadata).toBeNull();
    expect(s.data.prepare("SELECT status FROM intake WHERE ident = 'doi:10.1000/nothing'").pluck().get()).toBe("not_found");
  });

  it("reads arXiv, with the journal DOI when published", async () => {
    const r = await identifyPaper(s, "arXiv:2101.00001");
    expect(r.metadata).toMatchObject({ title: "A Preprint & More", authors: ["Ann Doe", "Bo Roe"], year: 2021, item_type: "preprint" });
    expect(r.journal_doi).toBe("10.2000/pub.1");
    expect(r.open_access).toMatchObject({ pdf_url: "https://arxiv.org/pdf/2101.00001" });
  });

  it("warns when the DOI is a book", async () => {
    const r = await identifyPaper(s, "10.1000/book.1");
    expect(r.warnings?.[0]).toMatch(/not a paper/);
  });
});

describe("file_paper", () => {
  it("prepares zotero_add_item into the staging collection, never a duplicate", async () => {
    const r = await filePaper(s, { papers: ["10.1000/new.1"] }, "owner@example.org");
    expect(r.calls).toEqual([{ tool: "zotero_add_item", arguments: { source: "10.1000/new.1", source_type: "doi", collections: ["Papers MCP/Staging"], create_missing_collections: true, if_exists: "file", attach_mode: "auto" } }]);
    expect(r.papers[0]).toMatchObject({ action: "add", title: "A New Paper" });
    expect(s.data.prepare("SELECT status, updated_by FROM intake").get()).toEqual({ status: "prepared", updated_by: "owner@example.org" });
  });

  it("attaches a free PDF to a paper in Zotero, by key, citekey, or DOI", async () => {
    // The attached PDF is named for people, from the item's record: its authors, year, and title.
    s.db.prepare("UPDATE items SET data = json_set(data, '$.creators', json('[{\"creatorType\":\"author\",\"lastName\":\"Roe\",\"firstName\":\"Ann\"}]')) WHERE key = 'INOPDF01'").run();
    const r = await filePaper(s, { papers: ["INOPDF01", "@citeinopdf02", "10.1000/have.1"] });
    expect(r.calls.map((c) => c.arguments)).toEqual([
      { item_key: "INOPDF01", open_access: true, filename: "Roe - 2020 - Already Here.pdf" },
      { item_key: "INOPDF02", open_access: true, filename: "2020 - No Free Copy.pdf" },
      { item_key: "INOPDF01", open_access: true, filename: "Roe - 2020 - Already Here.pdf" },
    ]);
    expect(r.papers[2]).toMatchObject({ paper: "INOPDF01", action: "attach_pdf" });
  });

  it("does nothing for a paper with a PDF, and asks a person for one with no DOI", async () => {
    const r = await filePaper(s, { papers: ["IHAVEPDF", "INODOI03"] });
    expect(r.calls).toEqual([]);
    expect(r.papers.map((p) => p.action)).toEqual(["none", "needs_pdf"]);
  });

  it("files a published preprint by its journal DOI, with the arXiv PDF as a follow-up", async () => {
    const r = await filePaper(s, { papers: ["2101.00001"] });
    expect(r.calls[0].arguments).toMatchObject({ source: "10.2000/pub.1", source_type: "doi" });
    expect(r.papers[0].follow_up).toMatch(/arxiv\.org\/pdf\/2101\.00001/);
  });

  it("files a PubMed record with no DOI by its PMID", async () => {
    const r = await filePaper(s, { papers: ["PMID 12345"] });
    expect(r.calls[0].arguments).toMatchObject({ source: "12345", source_type: "pmid" });
  });

  it("never files a reference or a book", async () => {
    const r = await filePaper(s, { papers: ["Doe 2021 A new paper", "10.1000/book.1"] });
    expect(r.calls).toEqual([]);
    expect(r.papers.map((p) => p.action)).toEqual(["confirm", "refused"]);
  });

  it("uses another collection when asked", async () => {
    const r = await filePaper(s, { papers: ["10.1000/new.1"], collection: "Reading/2026" });
    expect(r.calls[0].arguments.collections).toEqual(["Reading/2026"]);
  });
});

describe("intake_worklist", () => {
  it("groups papers without a PDF by whether a free copy exists, checking 50 DOIs per request", async () => {
    let w = await intakeWorklist(s);
    expect(w.missing_pdf.counts).toEqual({ free_copy: 0, no_free_copy: 0, not_checked: 2, no_doi: 1 });
    expect(requests).toEqual([]);
    w = await intakeWorklist(s, { check_open_access: true });
    expect(w.missing_pdf.counts).toEqual({ free_copy: 1, no_free_copy: 1, not_checked: 0, no_doi: 1 });
    expect(w.missing_pdf.free_copy[0]).toMatchObject({ paper: "INOPDF01", doi: "10.1000/HAVE.1", version: "acceptedVersion" });
    expect(requests).toHaveLength(1);
    await intakeWorklist(s, { check_open_access: true });
    expect(requests).toHaveLength(1);
  });

  it("drops skipped papers, and marks a prepared filing filed once its PDF is in Zotero", async () => {
    await filePaper(s, { papers: ["INODOI03"], skip: true, reason: "print only" });
    await filePaper(s, { papers: ["10.1000/new.1"] });
    let w = await intakeWorklist(s);
    expect(w.missing_pdf.counts.no_doi).toBe(0);
    expect(w.lookups.counts).toEqual({ prepared: 1 });
    putItem("INEWITEM", { title: "A New Paper", doi: "10.1000/new.1" }, true);
    w = await intakeWorklist(s);
    expect(w.lookups.counts).toEqual({});
    expect(s.data.prepare("SELECT status, item_key FROM intake WHERE ident = 'doi:10.1000/new.1'").get()).toEqual({ status: "filed", item_key: "INEWITEM" });
  });

  it("skips a paper in Zotero named by its PMID", async () => {
    putItem("IPUBMED4", { title: "A PubMed Paper", extra: "PMID: 12345" });
    await filePaper(s, { papers: ["PMID 12345"], skip: true });
    expect(s.data.prepare("SELECT ident FROM intake").pluck().get()).toBe("zotero:IPUBMED4");
    const w = await intakeWorklist(s, { limit: 50 });
    expect(w.missing_pdf.no_doi.map((r) => r.paper)).toEqual(["INODOI03"]);
  });

  it("marks a filing with no DOI filed once its PDF is in Zotero, matched by PMID", async () => {
    await filePaper(s, { papers: ["PMID 12345"] });
    expect(s.data.prepare("SELECT doi FROM intake WHERE ident = 'pmid:12345'").pluck().get()).toBeNull();
    putItem("IPUBMED5", { title: "A PubMed Paper", extra: "PMID: 12345" }, true);
    await intakeWorklist(s);
    expect(s.data.prepare("SELECT status, item_key FROM intake WHERE ident = 'pmid:12345'").get()).toEqual({ status: "filed", item_key: "IPUBMED5" });
  });

  it("leaves data.db alone when the page is shown", async () => {
    await filePaper(s, { papers: ["10.1000/new.1"] });
    putItem("INEWITEM", { title: "A New Paper", doi: "10.1000/new.1" }, true);
    const html = await intakePage(s);
    expect(html).not.toContain("10.1000/new.1</td>");
    expect(s.data.prepare("SELECT status FROM intake WHERE ident = 'doi:10.1000/new.1'").pluck().get()).toBe("prepared");
  });

  it("renders the page, escaped, without asking any service", async () => {
    putItem("IEVIL001", { title: "<script>alert(1)</script>" });
    const html = await intakePage(s);
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>alert");
    expect(requests).toEqual([]);
  });
});
