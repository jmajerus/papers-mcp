import { existsSync, readFileSync } from "node:fs";
import { type LabelPage, readPdfMetadata } from "@jmajerus/pdf-text";
import type { DB } from "./db.js";
import { filePath, pinFor } from "./indexer.js";
import { LABEL_RULES, type LabelSource, type ProducerInfo, decideLabels, labelToSend } from "./labels.js";

/**
 * What deciding every indexed PDF's labels again by LABEL_RULES would change (quote-mcp's unpaginated-locators
 * brief, Phase 3), for the owner to review before the release that adopts them is deployed. Changes nothing: it
 * opens the index and data.db read-only, and reads each PDF's maker from the copy kept for render_page when the
 * index doesn't have it yet. For each PDF whose label_source or labels would change: what they are and would be,
 * and each verified anchor on it (a quote saved in quote-mcp) with the page_label quote-mcp has and would get.
 */

export interface DryRunAnchor { quote_id: number; file_page: number; page_label: string | null; would_be: string | null }

export interface DryRunPdf {
  attachment: string; item: string; citekey: string | null; title: string; pages: number;
  producer: string | null; creator: string | null;
  label_source: string | null; would_be: LabelSource;
  /** Pages whose stored label would change. */
  labels_changed: number;
  first_labels: { now: (string | null)[]; would_be: (string | null)[] };
  unpaginated_hint: boolean;
  detected: { tier: 1 | 2; producer: string | null } | null;
  notes: string[];
  anchors: DryRunAnchor[];
}

export interface DryRunReport {
  generated_at: string; rules: string;
  /** Indexed PDFs by label_source now and as they would be. */
  sources: { now: Record<string, number>; would_be: Record<string, number> };
  /** Moves of label_source, "inferred → file": how many PDFs, and their verified anchors. */
  moves: Record<string, { pdfs: number; anchors: number }>;
  /** Indexed PDFs whose maker had to be read from the kept copy, and those with no kept copy (decided without it). */
  metadata: { from_file: number; unread: string[] };
  /** Every PDF whose label_source or labels would change. */
  changes: DryRunPdf[];
  /** PDFs that would stay "file" with unpaginated_hint (tier 2: an ambiguous or unnamed maker), with their verified anchors. */
  hints: { attachment: string; item: string; citekey: string | null; title: string; producer: string | null; creator: string | null; anchors: number }[];
}

const count = (values: (string | null)[]) => values.reduce<Record<string, number>>((n, v) => ({ ...n, [String(v)]: (n[String(v)] ?? 0) + 1 }), {});

export function labelDryRun(index: DB, data: DB, filesDir: string): DryRunReport {
  const hasMaker = (index.prepare("SELECT name FROM pragma_table_info('files')").pluck().all() as string[]).includes("pdf_metadata_read");
  const files = index.prepare(`SELECT f.attachment_key, f.md5, f.label_source, f.page_count, ${hasMaker ? "f.pdf_producer, f.pdf_creator, f.pdf_metadata_read" : "NULL AS pdf_producer, NULL AS pdf_creator, NULL AS pdf_metadata_read"},
      i.key AS item, i.citekey, i.title, i.pages AS zotero_pages
    FROM files f JOIN attachments a ON a.key = f.attachment_key JOIN items i ON i.key = a.parent_key
    WHERE f.page_count IS NOT NULL ORDER BY i.key, a.key`).all() as {
      attachment_key: string; md5: string | null; label_source: string | null; page_count: number; pdf_producer: string | null; pdf_creator: string | null;
      pdf_metadata_read: number | null; item: string; citekey: string | null; title: string; zotero_pages: string | null;
    }[];
  const legacy = !(data.prepare("SELECT name FROM pragma_table_info('label_pins')").pluck().all() as string[]).includes("unpaginated");
  const pagesOf = index.prepare("SELECT page_index, label, pdf_label, margins, text FROM pages WHERE attachment_key = ? ORDER BY page_index");
  const anchorsOf = data.prepare("SELECT quote_id, start_page, page_label FROM anchors WHERE attachment_key = ? AND status = 'verified' ORDER BY quote_id");
  const report: DryRunReport = { generated_at: new Date().toISOString(), rules: LABEL_RULES, sources: { now: {}, would_be: {} }, moves: {}, metadata: { from_file: 0, unread: [] }, changes: [], hints: [] };
  const after: string[] = [];

  for (const f of files) {
    let metadata: ProducerInfo | undefined = f.pdf_metadata_read ? { producer: f.pdf_producer, creator: f.pdf_creator } : undefined;
    if (!metadata) {
      const path = filePath(filesDir, f.attachment_key);
      if (existsSync(path)) {
        metadata = readPdfMetadata(new Uint8Array(readFileSync(path)));
        report.metadata.from_file++;
      } else report.metadata.unread.push(f.attachment_key);
    }
    const rows = pagesOf.all(f.attachment_key) as { page_index: number; label: string | null; pdf_label: string | null; margins: string | null; text: string }[];
    const pages: LabelPage[] = rows.map((r) => ({ page_index: r.page_index, label: r.pdf_label, text: r.text, margins: r.margins ? JSON.parse(r.margins) as string[] : undefined }));
    const d = decideLabels(pages, { zoteroPages: f.zotero_pages, pin: pinFor(data, f.attachment_key, f.md5, { legacy }), metadata });
    after.push(d.source);
    const changed = rows.filter((r, i) => (d.labels[i] ?? null) !== r.label).length;
    if (d.source === f.label_source && !changed) {
      if (d.unpaginated_hint) {
        report.hints.push({ attachment: f.attachment_key, item: f.item, citekey: f.citekey, title: f.title, producer: metadata?.producer ?? null, creator: metadata?.creator ?? null,
          anchors: (anchorsOf.all(f.attachment_key) as unknown[]).length });
      }
      continue;
    }
    const anchors = (anchorsOf.all(f.attachment_key) as { quote_id: number; start_page: number; page_label: string | null }[]).map((a) => ({
      quote_id: a.quote_id, file_page: a.start_page + 1, page_label: a.page_label, would_be: labelToSend(d.labels[a.start_page] ?? null, d.source),
    }));
    report.changes.push({
      attachment: f.attachment_key, item: f.item, citekey: f.citekey, title: f.title, pages: f.page_count,
      producer: metadata?.producer ?? null, creator: metadata?.creator ?? null,
      label_source: f.label_source, would_be: d.source, labels_changed: changed,
      first_labels: { now: rows.slice(0, 5).map((r) => r.label), would_be: d.labels.slice(0, 5) },
      unpaginated_hint: d.unpaginated_hint, detected: d.detected, notes: d.notes, anchors,
    });
    const move = `${f.label_source} → ${d.source}`;
    const m = report.moves[move] ??= { pdfs: 0, anchors: 0 };
    m.pdfs++;
    m.anchors += anchors.length;
  }
  report.sources = { now: count(files.map((f) => f.label_source)), would_be: count(after) };
  return report;
}

/** The report as lines for a person: the totals, then each PDF that would change with its anchors. */
export function dryRunText(r: DryRunReport): string {
  const out = [
    `Label dry run by ${r.rules}, ${r.generated_at}`,
    `label_source now:      ${JSON.stringify(r.sources.now)}`,
    `label_source would be: ${JSON.stringify(r.sources.would_be)}`,
    `Maker read from the kept file for ${r.metadata.from_file} PDF(s)${r.metadata.unread.length ? `; no kept file for ${r.metadata.unread.join(", ")}` : ""}.`,
    ...Object.entries(r.moves).map(([move, m]) => `  ${move}: ${m.pdfs} PDF(s), ${m.anchors} verified anchor(s)`),
  ];
  for (const c of r.changes) {
    out.push("", `${c.citekey ?? c.item} (${c.attachment}, ${c.pages} pp.): ${c.label_source} → ${c.would_be}, ${c.labels_changed} label(s) change`,
      `  ${c.title}`, `  made by: ${c.producer ?? "-"} / ${c.creator ?? "-"}${c.detected ? `; tier ${c.detected.tier} (${c.detected.producer ?? "no maker named"})` : ""}${c.unpaginated_hint ? "; unpaginated_hint" : ""}`,
      `  first labels: ${JSON.stringify(c.first_labels.now)} → ${JSON.stringify(c.first_labels.would_be)}`);
    for (const n of c.notes) out.push(`  note: ${n}`);
    for (const a of c.anchors) out.push(`  quote ${a.quote_id} (file_page ${a.file_page}): ${a.page_label ?? "null"} → ${a.would_be ?? "null"}`);
  }
  if (r.hints.length) {
    out.push("", `Staying "file" with unpaginated_hint (tier 2), ${r.hints.length} PDF(s):`);
    for (const h of r.hints) out.push(`  ${h.citekey ?? h.item} (${h.attachment}): made by ${h.producer ?? "-"} / ${h.creator ?? "-"}, ${h.anchors} verified anchor(s); ${h.title}`);
  }
  return out.join("\n");
}
