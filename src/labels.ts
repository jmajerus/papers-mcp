import { type LabelDecision, type LabelPage, type LabelPin, type ProducerInfo, decideLabels as decide } from "@jmajerus/pdf-text";

export { type LabelDecision, type LabelPin, type LabelSource, type ProducerInfo, PRINTED_SOURCES, labelToSend, zoteroRange } from "@jmajerus/pdf-text";

/**
 * The page label to cite for each page of a paper's PDF, decided by @jmajerus/pdf-text's decideLabels, the one
 * decision corpus-mcp makes for books too (quote-mcp's unpaginated-locators brief, Phase 3). In order:
 *
 *   pinned        a numbering someone checked (pin_page_labels), or unpaginated: true
 *   pdf           the PDF's own page labels, unless they are only 1, 2, 3… (which say nothing)
 *   inferred      the printed numbering read from the contents, running heads and folios
 *   zotero_pages  Zotero's page range for the item, when it spans exactly the file's pages
 *   unpaginated   tier 1: a converter (calibre, wkhtmltopdf, Chrome…) made it from a reflowable text, and it
 *                 has no page-label metadata and no printed numbering: every label null, cited by section
 *   file          the file positions, when nothing better is known; unpaginated_hint (tier 2) when its maker
 *                 is unknown or makes both kinds, so a page should be checked before pinning either way
 *
 * A journal article usually starts mid-volume (its first page printed 347), so papers infer with offsets far
 * below 0. pages.label keeps the file positions for a "file" source, so read_paper and the Reader can name a page
 * by them; verify, cite_passage, and the anchors quote-mcp follows send null for them (labelToSend).
 */

/** inferNumbering's offsets for papers: file page = printed page + offset, and printed pages run far past the file's. */
export const PAPER_OFFSETS = { min: -9999, max: 40 };

/**
 * The rules the stored labels were decided by: the pdf-text release. When it changes, the refresh decides every
 * PDF's labels again from its stored pages (relabelAll), since the files themselves don't need extracting again.
 */
export const LABEL_RULES = "pdf-text-1.3.0";

export interface DecideArgs {
  zoteroPages: string | null;
  pin: LabelPin | null;
  /** The PDF's Producer and Creator; undefined when not read yet, which turns unpaginated detection off. */
  metadata?: ProducerInfo;
}

export function decideLabels(pages: LabelPage[], { zoteroPages, pin, metadata }: DecideArgs): LabelDecision {
  return decide(pages, { pin, zoteroPages, metadata, offsets: PAPER_OFFSETS, autoUnpaginated: true });
}

/** What files.numbering keeps of a decision, for get_paper_outline. */
export const numberingOf = (d: LabelDecision) => JSON.stringify({
  inferred: d.inferred, zotero_pages: d.zotero_pages, detected: d.detected, unpaginated_hint: d.unpaginated_hint, notes: d.notes,
});
