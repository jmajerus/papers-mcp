import * as mupdf from "mupdf";
import { zipSync } from "fflate";

/** A PDF whose pages carry these paragraphs, a running head, and a printed folio (from firstFolio), as a journal prints them. */
export function makePdf(pages: string[][], options: { firstFolio?: number; head?: string } = {}): Uint8Array {
  const doc = new mupdf.PDFDocument();
  const font = doc.addSimpleFont(new mupdf.Font("Times-Roman"));
  const resources = doc.addObject({ Font: { F1: font } });
  const esc = (t: string) => t.replace(/[\\()]/g, (c) => `\\${c}`);
  pages.forEach((paragraphs, i) => {
    let y = 700;
    const ops: string[] = [];
    if (options.head) ops.push(`BT /F1 9 Tf 72 760 Td (${esc(options.head)}) Tj ET`);
    for (const paragraph of paragraphs) {
      // Wrap at ~80 characters a line, a blank line between paragraphs.
      const words = paragraph.split(" ");
      let line = "";
      for (const w of words) {
        if ((line + " " + w).length > 80) { ops.push(`BT /F1 11 Tf 72 ${y} Td (${esc(line.trim())}) Tj ET`); y -= 14; line = ""; }
        line += " " + w;
      }
      if (line.trim()) { ops.push(`BT /F1 11 Tf 72 ${y} Td (${esc(line.trim())}) Tj ET`); y -= 14; }
      y -= 14;
    }
    if (options.firstFolio !== undefined) ops.push(`BT /F1 10 Tf 300 30 Td (${options.firstFolio + i}) Tj ET`);
    const page = doc.addPage([0, 0, 612, 792], 0, resources, ops.join("\n"));
    doc.insertPage(-1, page);
  });
  return doc.saveToBuffer("").asUint8Array();
}

/** Zotero's WebDAV form of an attachment: a zip holding the one file. */
export const zoteroZip = (filename: string, data: Uint8Array) => zipSync({ [filename]: data });

const words = "the social meaning of work has changed as people move between occupations and institutions over time".split(" ");
/** Filler prose: n sentences, varied by seed, long enough to count as a text layer. */
export function prose(seed: number, sentences = 6): string {
  const out: string[] = [];
  for (let s = 0; s < sentences; s++) {
    const n = 12 + ((seed + s) % 5);
    const sentence = Array.from({ length: n }, (_, i) => words[(seed * 7 + s * 3 + i) % words.length]).join(" ");
    out.push(sentence[0].toUpperCase() + sentence.slice(1) + ".");
  }
  return out.join(" ");
}
