import { type LabelPage, type LabelRange, type PrintedNumbering, inferNumbering, pinnedLabels } from "@jmajerus/pdf-text";

/**
 * The page label to cite for each page of a paper's PDF. A journal article usually starts mid-volume (its
 * first page printed 347), so the file position is almost never the page to cite. In order:
 *
 *   pinned        a numbering someone checked (pin_page_labels)
 *   pdf           the PDF's own page labels, unless they are only 1, 2, 3… (which say nothing)
 *   inferred      the printed numbering read from the running heads and folios (@jmajerus/pdf-text)
 *   zotero_pages  Zotero's page range for the item, when it spans exactly the file's pages
 *   file          the file positions, when nothing better is known: get_paper_outline says so
 *   unpaginated   no printed pages to cite (pinned with pin_page_labels unpaginated: true): every label null,
 *                 and quotes from it are cited by section
 *
 * pages.label keeps the file positions for a "file" source, so read_paper and the Reader can name a page by
 * them; only verify and the anchors quote-mcp follows send null for them (labelToSend), so a file position is
 * never cited as a printed page.
 *
 * When inference and Zotero's range disagree, the folios win (they are on the file being cited) and the
 * disagreement is reported.
 */

export type LabelSource = "pinned" | "pdf" | "inferred" | "zotero_pages" | "file" | "unpaginated";

/** A pin: a checked printed numbering, or that the PDF has no printed pages to cite. */
export type LabelPin = LabelRange[] | "unpaginated";

/** Sources whose labels are printed page numbers, which a citation can give as "p. N". */
export const PRINTED_SOURCES: readonly LabelSource[] = ["pinned", "pdf", "inferred", "zotero_pages"];

/** The page label to send quote-mcp for a page with this stored label: null unless the source is printed numbering. */
export const labelToSend = (label: string | null, source: string | null): string | null =>
  source !== null && (PRINTED_SOURCES as readonly string[]).includes(source) ? label : null;

export interface LabelDecision {
  labels: (string | null)[];
  source: LabelSource;
  /** The numbering inferred from the folios, with its evidence and the pin that would apply it. */
  inferred: PrintedNumbering | null;
  /** Zotero's page range, as the item records it. */
  zotero_pages: string | null;
  notes: string[];
}

/** First and last page of a range like "347-372", "347–72", or "e1234"; null when it isn't one. */
export function zoteroRange(pages: string | null): { first: number; last: number | null } | null {
  const m = /^\s*(\d+)\s*(?:[-–—]\s*(\d+))?\s*$/.exec(pages ?? "");
  if (!m) return null;
  const first = Number(m[1]);
  let last = m[2] ? Number(m[2]) : null;
  // "347–72" abbreviates 372.
  if (last !== null && last < first && m[2].length < m[1].length) last = Number(m[1].slice(0, m[1].length - m[2].length) + m[2]);
  return { first, last: last !== null && last >= first ? last : null };
}

/** What the inferred numbering prints on file page 1 (file_page = printed + offset). */
const firstPrinted = (n: PrintedNumbering) => 1 - n.offset;

export function decideLabels(pages: LabelPage[], zoteroPages: string | null, pin: LabelPin | null): LabelDecision {
  const count = pages.length;
  const notes: string[] = [];
  const { numbering: inferred } = inferNumbering(pages, undefined, { offsets: { min: -9999, max: 40 } });
  const range = zoteroRange(zoteroPages);
  const base = { inferred, zotero_pages: zoteroPages, notes };
  if (pin === "unpaginated") return { ...base, labels: pages.map(() => null), source: "unpaginated" };
  if (pin?.length) return { ...base, labels: pinnedLabels(pin, count), source: "pinned" };

  const pdf = pages.map((p) => p.label);
  const plain = pdf.every((label, i) => label === null || label === String(i + 1));
  if (!plain) return { ...base, labels: pdf, source: "pdf" };

  if (inferred) {
    const labels = pinnedLabels([inferred.suggested_pin], count);
    if (range && firstPrinted(inferred) !== range.first) {
      notes.push(`The folios number file page 1 as ${firstPrinted(inferred)}, but Zotero records pages ${zoteroPages}: the file may be another version (a preprint, a manuscript, a reprint or translation) than the one the record describes. The folios were used. Check with render_page before citing the record with these pages.`);
    } else if (range?.last != null) {
      // Pages after the article's last page are a vendor's or archive's additions (a copyright notice), not the article.
      const last = range.last;
      const extra = labels.filter((l) => l !== null && Number(l) > last).length;
      if (extra) {
        notes.push(`${extra} page(s) after page ${last}, where Zotero says the article ends, have no label: they aren't part of the article as printed.`);
        return { ...base, labels: labels.map((l) => (l !== null && Number(l) > last ? null : l)), source: "inferred" };
      }
    }
    return { ...base, labels, source: "inferred" };
  }
  if (range && range.last !== null && range.last - range.first + 1 === count) {
    return { ...base, labels: pinnedLabels([{ file_page: 1, page_label: String(range.first) }], count), source: "zotero_pages" };
  }
  if (range && range.first !== 1) {
    notes.push(`Zotero records pages ${zoteroPages}, but the file has ${count} pages and no folios to place them, so page_label is the file position. Check with render_page and pin the numbering.`);
  }
  return { ...base, labels: pages.map((_, i) => String(i + 1)), source: "file" };
}
