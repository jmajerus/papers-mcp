import { extractDocument } from "@jmajerus/pdf-text";
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { LABEL_RULES, decideLabels, zoteroRange } from "../src/labels.js";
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
    const d = decideLabels(labelPages(makePdf(body(4), { firstFolio: 347, head: "Journal of Work 12(3)" })), { zoteroPages: "347-350", pin: null });
    expect(d.source).toBe("inferred");
    expect(d.labels).toEqual(["347", "348", "349", "350"]);
    expect(d.notes).toEqual([]);
  });

  it("keeps the folios and says so when Zotero's range disagrees", () => {
    const d = decideLabels(labelPages(makePdf(body(4), { firstFolio: 347 })), { zoteroPages: "1-4", pin: null });
    expect(d.source).toBe("inferred");
    expect(d.labels[0]).toBe("347");
    expect(d.notes[0]).toMatch(/Zotero records pages 1-4/);
  });

  it("leaves pages after the article's last page unlabelled", () => {
    const d = decideLabels(labelPages(makePdf([...body(3).map((p) => p), ["Copyright of the Journal is the property of its publisher. " + prose(9)]], { firstFolio: 347 })), { zoteroPages: "347-349", pin: null });
    expect(d.source).toBe("inferred");
    expect(d.labels).toEqual(["347", "348", "349", null]);
    expect(d.notes[0]).toMatch(/after page 349/);
  });

  it("doesn't cite a numbering below pdf-text's bar, but keeps it as a pin to check", () => {
    // Folios on 3 of 8 pages: enough to suggest, short of the 5 the bar asks of a longer PDF.
    const pages = labelPages(makePdf(body(8), { firstFolio: 347 })).map((p, i) => (i < 3 ? p : { ...p, margins: [] }));
    const d = decideLabels(pages, { zoteroPages: null, pin: null });
    expect(d.source).toBe("file");
    expect(d.labels[0]).toBe("1");
    expect(d.inferred?.suggested_pin).toEqual({ file_page: 1, page_label: "347" });
    expect(d.notes[0]).toMatch(/isn't cited without a pin/);
  });

  it("uses Zotero's range when it spans exactly the file and there are no folios", () => {
    const d = decideLabels(labelPages(makePdf(body(3))), { zoteroPages: "88-90", pin: null });
    expect(d.source).toBe("zotero_pages");
    expect(d.labels).toEqual(["88", "89", "90"]);
  });

  it("falls back to file positions, with a note, when nothing places the pages", () => {
    const d = decideLabels(labelPages(makePdf(body(3))), { zoteroPages: "88-99", pin: null });
    expect(d.source).toBe("file");
    expect(d.labels).toEqual(["1", "2", "3"]);
    expect(d.notes[0]).toMatch(/pin the numbering/);
  });

  it("puts a pin above everything", () => {
    const d = decideLabels(labelPages(makePdf(body(3), { firstFolio: 347 })), { zoteroPages: "347-349", pin: [{ file_page: 2, page_label: "10" }] });
    expect(d.source).toBe("pinned");
    expect(d.labels).toEqual([null, "10", "11"]);
  });

  it("gives an unpaginated pin no labels at all", () => {
    const d = decideLabels(labelPages(makePdf(body(3), { firstFolio: 347 })), { zoteroPages: "347-349", pin: "unpaginated" });
    expect(d.source).toBe("unpaginated");
    expect(d.labels).toEqual([null, null, null]);
  });
});

describe("unpaginated detection (pdf-text's shared decision)", () => {
  const plain = () => labelPages(makePdf(body(3)));
  it("marks a converter's PDF with no numbering unpaginated (tier 1 is on for papers)", () => {
    const d = decideLabels(plain(), { zoteroPages: null, pin: null, metadata: { producer: "calibre 7.2.0", creator: null } });
    expect(d).toMatchObject({ source: "unpaginated", detected: { tier: 1, producer: "calibre" }, unpaginated_hint: false });
    expect(d.labels).toEqual([null, null, null]);
  });

  it("keeps an ambiguous or unnamed maker's PDF as file positions, with a hint", () => {
    for (const metadata of [{ producer: "pandoc", creator: null }, { producer: null, creator: null }]) {
      expect(decideLabels(plain(), { zoteroPages: null, pin: null, metadata })).toMatchObject({ source: "file", unpaginated_hint: true, detected: { tier: 2 } });
    }
  });

  it("detects nothing when the maker hasn't been read, or a numbering or Zotero's range places the pages", () => {
    expect(decideLabels(plain(), { zoteroPages: null, pin: null })).toMatchObject({ source: "file", detected: null, unpaginated_hint: false });
    const calibre = { producer: "calibre 7.2.0", creator: null };
    expect(decideLabels(labelPages(makePdf(body(3), { firstFolio: 347 })), { zoteroPages: null, pin: null, metadata: calibre }).source).toBe("inferred");
    expect(decideLabels(plain(), { zoteroPages: "88-90", pin: null, metadata: calibre }).source).toBe("zotero_pages");
    expect(decideLabels(plain(), { zoteroPages: null, pin: [{ file_page: 1, page_label: "5" }], metadata: calibre }).source).toBe("pinned");
  });

  it("names the installed pdf-text in LABEL_RULES, so a new release decides every PDF again", () => {
    const { version } = JSON.parse(readFileSync(new URL("../node_modules/@jmajerus/pdf-text/package.json", import.meta.url), "utf8")) as { version: string };
    expect(LABEL_RULES).toBe(`pdf-text-${version}`);
  });
});

describe("ftsQuery", () => {
  it("ANDs words, keeps phrases and prefixes, and adds ligature-damaged spellings", () => {
    expect(ftsQuery('work "social meaning" institu*')).toBe('"work" AND "social meaning" AND "institu"*');
    expect(ftsQuery("different")).toContain('"diferent"');
    expect(() => ftsQuery(" ** ")).toThrow(/at least one word/);
  });
});
