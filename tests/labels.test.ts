import { extractDocument } from "@jmajerus/pdf-text";
import { describe, expect, it } from "vitest";
import { decideLabels, zoteroRange } from "../src/labels.js";
import { ftsQuery } from "../src/papers.js";
import { makePdf, prose } from "./fixtures.js";

function labelPages(pdf: Uint8Array) {
  return extractDocument(pdf, "pdf", { margins: true }).pages.map((p) => ({ page_index: p.index, label: p.label, text: p.paragraphs.join("\n\n"), margins: p.margins }));
}
const body = (n: number) => Array.from({ length: n }, (_, i) => [prose(i), prose(i + 20)]);

describe("zoteroRange", () => {
  it("reads full, abbreviated, and single pages", () => {
    expect(zoteroRange("347-372")).toEqual({ first: 347, last: 372 });
    expect(zoteroRange("347–72")).toEqual({ first: 347, last: 372 });
    expect(zoteroRange("12")).toEqual({ first: 12, last: null });
    expect(zoteroRange("e1234")).toBeNull();
    expect(zoteroRange(null)).toBeNull();
  });
});

describe("decideLabels", () => {
  it("reads a journal article's numbering from its folios", () => {
    const d = decideLabels(labelPages(makePdf(body(4), { firstFolio: 347, head: "Journal of Work 12(3)" })), "347-350", null);
    expect(d.source).toBe("inferred");
    expect(d.labels).toEqual(["347", "348", "349", "350"]);
    expect(d.notes).toEqual([]);
  });

  it("keeps the folios and says so when Zotero's range disagrees", () => {
    const d = decideLabels(labelPages(makePdf(body(4), { firstFolio: 347 })), "1-4", null);
    expect(d.source).toBe("inferred");
    expect(d.labels[0]).toBe("347");
    expect(d.notes[0]).toMatch(/Zotero records pages 1-4/);
  });

  it("leaves pages after the article's last page unlabelled", () => {
    const d = decideLabels(labelPages(makePdf([...body(3).map((p) => p), ["Copyright of the Journal is the property of its publisher. " + prose(9)]], { firstFolio: 347 })), "347-349", null);
    expect(d.source).toBe("inferred");
    expect(d.labels).toEqual(["347", "348", "349", null]);
    expect(d.notes[0]).toMatch(/after page 349/);
  });

  it("uses Zotero's range when it spans exactly the file and there are no folios", () => {
    const d = decideLabels(labelPages(makePdf(body(3))), "88-90", null);
    expect(d.source).toBe("zotero_pages");
    expect(d.labels).toEqual(["88", "89", "90"]);
  });

  it("falls back to file positions, with a note, when nothing places the pages", () => {
    const d = decideLabels(labelPages(makePdf(body(3))), "88-99", null);
    expect(d.source).toBe("file");
    expect(d.labels).toEqual(["1", "2", "3"]);
    expect(d.notes[0]).toMatch(/pin the numbering/);
  });

  it("puts a pin above everything", () => {
    const d = decideLabels(labelPages(makePdf(body(3), { firstFolio: 347 })), "347-349", [{ file_page: 2, page_label: "10" }]);
    expect(d.source).toBe("pinned");
    expect(d.labels).toEqual([null, "10", "11"]);
  });

  it("gives an unpaginated pin no labels at all", () => {
    const d = decideLabels(labelPages(makePdf(body(3), { firstFolio: 347 })), "347-349", "unpaginated");
    expect(d.source).toBe("unpaginated");
    expect(d.labels).toEqual([null, null, null]);
  });
});

describe("ftsQuery", () => {
  it("ANDs words, keeps phrases and prefixes, and adds ligature-damaged spellings", () => {
    expect(ftsQuery('work "social meaning" institu*')).toBe('"work" AND "social meaning" AND "institu"*');
    expect(ftsQuery("different")).toContain('"diferent"');
    expect(() => ftsQuery(" ** ")).toThrow(/at least one word/);
  });
});
