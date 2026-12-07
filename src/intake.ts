import { calibreWorklist } from "./calibre.js";
import { uploadWorklist } from "./uploads.js";
import { PAPER_TYPES, now } from "./db.js";
import {
  type Identifier, type Metadata, type OpenAccess, LookupError, lookupArxiv, lookupDoi, lookupPmid, normalizeDoi, openAccessForDoi,
  openAccessForDois, parseIdentifier, searchReference,
} from "./lookup.js";
import { type ItemRow, type Stores, ToolError, describe, files, resolvePaper } from "./papers.js";

/**
 * Intake by identifier (PLAN.md, Intake, route 1; stage 2). papers-mcp never writes to Zotero: identify_paper
 * looks a paper up, file_paper prepares the zotero-mcp calls that file it (or attach a free PDF to a paper
 * already in Zotero), and an agent the owner approves makes them. The intake table in data.db keeps what was
 * prepared, skipped, or couldn't be matched; the worklist adds the papers in Zotero that have no PDF.
 */

/** How long an open-access check stays good before the worklist asks again. */
const OA_TTL_DAYS = 30;

type Call = { tool: "zotero_add_item" | "zotero_attach_file"; arguments: Record<string, unknown> };

interface Identified {
  identifier: Identifier;
  metadata: Metadata | null;
  candidates?: Metadata[];
  journal_doi?: string | null;
  in_library: ItemRow | null;
  open_access: OpenAccess | null;
  warnings: string[];
}

const lookupConfig = (s: Stores) => ({ contactEmail: s.config.contactEmail });

const identOf = (id: Identifier): string =>
  id.kind === "doi" ? `doi:${id.doi.toLowerCase()}` : id.kind === "arxiv" ? `arxiv:${id.arxiv}` : id.kind === "pmid" ? `pmid:${id.pmid}` : `ref:${id.text.toLowerCase()}`;

function record(s: Stores, ident: string, row: { input: string; status: string; title?: string | null; doi?: string | null; item_key?: string | null; detail?: unknown }, by?: string): void {
  const t = now();
  s.data.prepare(`INSERT INTO intake (ident, input, status, title, doi, item_key, detail, updated_by, created_at, updated_at)
    VALUES (@ident, @input, @status, @title, @doi, @item_key, @detail, @by, @t, @t)
    ON CONFLICT (ident) DO UPDATE SET input = excluded.input, status = excluded.status, title = COALESCE(excluded.title, title),
      doi = COALESCE(excluded.doi, doi), item_key = COALESCE(excluded.item_key, item_key), detail = excluded.detail,
      updated_by = excluded.updated_by, updated_at = excluded.updated_at`).run({
    ident, input: row.input, status: row.status, title: row.title ?? null, doi: row.doi ?? null, item_key: row.item_key ?? null,
    detail: row.detail === undefined ? null : JSON.stringify(row.detail), by: by ?? null, t,
  });
}

const ITEM_COLUMNS = "key, item_type, title, creators, year, venue, doi, citekey, pages, trashed";

/** The paper in Zotero with this DOI, arXiv id, or PMID, if papers-mcp knows it (paper item types only). */
export function libraryMatch(s: Stores, m: { doi?: string | null; arxiv?: string | null; pmid?: string | null }): ItemRow | null {
  if (m.doi) {
    const want = m.doi.toLowerCase();
    const rows = s.db.prepare(`SELECT ${ITEM_COLUMNS} FROM items WHERE trashed = 0 AND doi IS NOT NULL`).all() as ItemRow[];
    const hit = rows.find((r) => normalizeDoi(r.doi)?.toLowerCase() === want);
    if (hit) return hit;
  }
  if (m.arxiv) {
    const hit = s.db.prepare(`SELECT ${ITEM_COLUMNS} FROM items WHERE trashed = 0 AND (data LIKE ? OR data LIKE ? OR data LIKE ?) LIMIT 1`)
      .get(`%arxiv.org/abs/${m.arxiv}%`, `%arXiv:${m.arxiv}%`, `%10.48550/arXiv.${m.arxiv}%`) as ItemRow | undefined;
    if (hit) return hit;
  }
  if (m.pmid) {
    const hit = s.db.prepare(`SELECT ${ITEM_COLUMNS} FROM items WHERE trashed = 0 AND (data LIKE ? OR data LIKE ?) LIMIT 1`)
      .get(`%PMID: ${m.pmid}\\n%`, `%PMID: ${m.pmid}"%`) as ItemRow | undefined;
    if (hit) return hit;
  }
  return null;
}

/** The DOI, arXiv id, or PMID an identifier names, for libraryMatch. */
function idFields(id: Identifier): { doi?: string; arxiv?: string; pmid?: string } {
  return id.kind === "doi" ? { doi: id.doi } : id.kind === "arxiv" ? { arxiv: id.arxiv } : id.kind === "pmid" ? { pmid: id.pmid } : {};
}

/** The same, from an intake row's ident (doi:…, arxiv:…, pmid:…). */
function identFields(ident: string): { doi?: string; arxiv?: string; pmid?: string } {
  const [kind, ...rest] = ident.split(":");
  const value = rest.join(":");
  return kind === "doi" ? { doi: value } : kind === "arxiv" ? { arxiv: value } : kind === "pmid" ? { pmid: value } : {};
}

function pdfsOf(s: Stores, item: ItemRow) {
  return files(s, item.key).map((f) => ({ attachment: f.attachment_key, status: f.status ?? "not indexed yet" }));
}

function cachedOa(s: Stores, doi: string): (OpenAccess & { checked_at: string }) | null {
  const r = s.db.prepare("SELECT * FROM open_access WHERE doi = ?").get(doi) as
    { available: number | null; pdf_url: string | null; landing_url: string | null; status: string | null; license: string | null; version: string | null; source: string; checked_at: string } | undefined;
  return r ? { ...r, available: r.available === 1 } : null;
}

function storeOa(s: Stores, doi: string, oa: OpenAccess | null): void {
  s.db.prepare(`INSERT OR REPLACE INTO open_access (doi, available, pdf_url, landing_url, status, license, version, source, checked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    doi, oa ? (oa.available ? 1 : 0) : null, oa?.pdf_url ?? null, oa?.landing_url ?? null, oa?.status ?? null, oa?.license ?? null, oa?.version ?? null,
    oa?.source ?? "OpenAlex (DOI unknown)", now(),
  );
}

async function identify(s: Stores, input: string): Promise<Identified> {
  const identifier = parseIdentifier(input);
  const config = lookupConfig(s);
  const warnings: string[] = [];
  let metadata: Metadata | null = null;
  let journal_doi: string | null | undefined;
  let candidates: Metadata[] | undefined;
  try {
    if (identifier.kind === "doi") metadata = await lookupDoi(identifier.doi, config);
    else if (identifier.kind === "arxiv") {
      const found = await lookupArxiv(identifier.arxiv, config);
      metadata = found?.metadata ?? null;
      journal_doi = found?.journal_doi ?? null;
    } else if (identifier.kind === "pmid") metadata = await lookupPmid(identifier.pmid, config);
    else candidates = await searchReference(identifier.text, config);
  } catch (error) {
    if (error instanceof LookupError) throw new ToolError(`Couldn't look ${input.slice(0, 80)} up: ${error.message} Try again later.`);
    throw error;
  }
  const doi = identifier.kind === "doi" ? identifier.doi : journal_doi ?? metadata?.doi ?? null;
  const in_library = libraryMatch(s, {
    doi, arxiv: identifier.kind === "arxiv" ? identifier.arxiv : null, pmid: identifier.kind === "pmid" ? identifier.pmid : metadata?.pmid,
  });
  let open_access: OpenAccess | null = null;
  if (identifier.kind === "arxiv" && metadata) {
    open_access = { available: true, pdf_url: `https://arxiv.org/pdf/${identifier.arxiv}`, landing_url: `https://arxiv.org/abs/${identifier.arxiv}`, status: "green", license: null, version: "submittedVersion", source: "arXiv" };
  } else if (doi && metadata) {
    try {
      open_access = await openAccessForDoi(doi, config);
      storeOa(s, doi, open_access);
    } catch (error) {
      if (!(error instanceof LookupError)) throw error;
      warnings.push(`The open-access check failed (${error.message}); filing still tries every source.`);
    }
  }
  if (metadata && !(PAPER_TYPES as readonly string[]).includes(metadata.item_type)) {
    warnings.push(`${metadata.source} has this as a ${metadata.item_type}, not a paper: books belong to corpus-mcp and holdings-mcp, and file_paper won't file it.`);
  }
  if (journal_doi) warnings.push(`This preprint was published as doi:${journal_doi}; file_paper files the published version, with the arXiv copy as its PDF when no other is free.`);
  return { identifier, metadata, candidates, journal_doi, in_library, open_access, warnings };
}

function libraryView(s: Stores, item: ItemRow) {
  return { ...describe(item, s.config.zotero.library), pdfs: pdfsOf(s, item) };
}

/** identify_paper: an identifier or reference in; its metadata, whether Zotero has it, and whether a free PDF exists out. Files nothing. */
export async function identifyPaper(s: Stores, input: string, by?: string) {
  const found = await identify(s, input);
  const { identifier, metadata, candidates, in_library, open_access, warnings } = found;
  const ident = identOf(identifier);
  let next: string;
  if (identifier.kind === "reference") {
    if (!candidates?.length) {
      record(s, ident, { input, status: "not_found" }, by);
      next = "Crossref found nothing like this reference. Look for a DOI by hand; the intake worklist keeps it until then.";
    } else {
      record(s, ident, { input, status: "confirm", detail: candidates }, by);
      next = "A person confirms which candidate (if any) this is; then pass its DOI to identify_paper or file_paper.";
    }
  } else if (!metadata) {
    record(s, ident, { input, status: "not_found" }, by);
    next = `No ${identifier.kind === "doi" ? "Crossref or OpenAlex" : identifier.kind === "arxiv" ? "arXiv" : "PubMed"} record for this ${identifier.kind}. Check it; the intake worklist keeps it until then.`;
  } else if (in_library) {
    const pdfs = pdfsOf(s, in_library);
    next = pdfs.length ? `Already in Zotero as ${in_library.citekey ?? in_library.key}, with a PDF: nothing to file.`
      : open_access?.available ? `In Zotero as ${in_library.citekey ?? in_library.key} without a PDF, and a free copy exists: file_paper prepares the call that attaches it.`
        : `In Zotero as ${in_library.citekey ?? in_library.key} without a PDF, and no free copy is known: a person supplies the PDF.`;
  } else {
    next = open_access?.available ? "Not in Zotero. file_paper prepares the call that files it with its free PDF."
      : "Not in Zotero, and no free copy is known. file_paper files it without a PDF, for a person to supply one.";
  }
  return {
    input, identifier, metadata, ...(candidates ? { candidates } : {}), ...(found.journal_doi ? { journal_doi: found.journal_doi } : {}),
    in_library: in_library ? libraryView(s, in_library) : null, open_access, next, ...(warnings.length ? { warnings } : {}),
  };
}

/** The call that attaches a free PDF to a paper already in Zotero, or why there is none. */
function attachPlan(s: Stores, item: ItemRow): { action: string; calls: Call[]; note?: string } {
  if (pdfsOf(s, item).length) return { action: "none", calls: [], note: "It already has a PDF." };
  const doi = normalizeDoi(item.doi);
  if (!doi) return { action: "needs_pdf", calls: [], note: "It has no DOI to find a free copy by: a person supplies the PDF with zotero_attach_file(item_key, file_path or url)." };
  const oa = cachedOa(s, doi);
  return {
    action: "attach_pdf", calls: [{ tool: "zotero_attach_file", arguments: { item_key: item.key, open_access: true } }],
    ...(oa && !oa.available ? { note: `No free copy was known when last checked (${oa.checked_at.slice(0, 10)}); zotero-mcp tries every source again.` } : {}),
  };
}

export interface FileArgs { papers: string[]; collection?: string; skip?: boolean; reason?: string }

/** file_paper: the zotero-mcp calls that file each paper (or attach its free PDF), for an agent to make once a person approves. */
export async function filePaper(s: Stores, args: FileArgs, by?: string) {
  const collection = args.collection?.trim() || s.config.stagingCollection;
  const results: Record<string, unknown>[] = [];
  const calls: Call[] = [];
  for (const input of args.papers.map((p) => p.trim()).filter(Boolean)) {
    // A paper already in Zotero, by its item key or citekey.
    let item: ItemRow | null = null;
    const identifier = parseIdentifier(input);
    if (identifier.kind === "reference" && !/\s/.test(input)) {
      try {
        item = resolvePaper(s, input);
      } catch (error) {
        if (!(error instanceof ToolError)) throw error;
      }
    }
    if (args.skip) {
      item ??= identifier.kind === "reference" ? null : libraryMatch(s, idFields(identifier));
      const ident = item ? `zotero:${item.key}` : identOf(identifier);
      record(s, ident, { input, status: "skipped", title: item?.title, item_key: item?.key, doi: identifier.kind === "doi" ? identifier.doi : item?.doi, detail: args.reason ? { reason: args.reason } : undefined }, by);
      results.push({ input, action: "skipped", ...(item ? { paper: item.key } : {}) });
      continue;
    }
    if (item) {
      const plan = attachPlan(s, item);
      calls.push(...plan.calls);
      if (plan.calls.length) record(s, `zotero:${item.key}`, { input, status: "prepared", title: item.title, doi: normalizeDoi(item.doi), item_key: item.key, detail: plan.calls }, by);
      results.push({ input, paper: item.key, citekey: item.citekey, title: item.title, action: plan.action, ...(plan.note ? { note: plan.note } : {}) });
      continue;
    }
    let found: Identified;
    try {
      found = await identify(s, input);
    } catch (error) {
      if (!(error instanceof ToolError)) throw error;
      results.push({ input, action: "error", note: error.message });
      continue;
    }
    const { metadata, in_library, open_access } = found;
    if (identifier.kind === "reference") {
      const status = found.candidates?.length ? "confirm" : "not_found";
      record(s, identOf(identifier), { input, status, detail: found.candidates }, by);
      results.push({ input, action: "confirm", note: "A pasted reference isn't filed until a person confirms the match: pass the chosen candidate's DOI.", candidates: found.candidates ?? [] });
      continue;
    }
    if (!metadata) {
      record(s, identOf(identifier), { input, status: "not_found" }, by);
      results.push({ input, action: "not_found", note: `No record for this ${identifier.kind}.` });
      continue;
    }
    if (in_library) {
      const plan = attachPlan(s, in_library);
      calls.push(...plan.calls);
      if (plan.calls.length) record(s, `zotero:${in_library.key}`, { input, status: "prepared", title: in_library.title, doi: normalizeDoi(in_library.doi), item_key: in_library.key, detail: plan.calls }, by);
      results.push({ input, paper: in_library.key, citekey: in_library.citekey, title: in_library.title, action: plan.action === "none" ? "in_library" : plan.action, ...(plan.note ? { note: plan.note } : {}) });
      continue;
    }
    if (!(PAPER_TYPES as readonly string[]).includes(metadata.item_type)) {
      results.push({ input, title: metadata.title, action: "refused", note: `${metadata.source} has this as a ${metadata.item_type}, not a paper. File it with zotero_add_item directly if it belongs in Zotero.` });
      continue;
    }
    const doi = found.journal_doi ?? metadata.doi;
    const source = doi ? { source: doi, source_type: "doi" }
      : identifier.kind === "arxiv" ? { source: `https://arxiv.org/abs/${identifier.arxiv}`, source_type: "url" }
        : { source: (identifier as { pmid: string }).pmid, source_type: "pmid" };
    const call: Call = {
      tool: "zotero_add_item",
      arguments: { ...source, collections: [collection], create_missing_collections: true, if_exists: "file", attach_mode: "auto" },
    };
    calls.push(call);
    const arxivPdf = identifier.kind === "arxiv" && found.journal_doi ? `https://arxiv.org/pdf/${identifier.arxiv}` : null;
    record(s, identOf(identifier), { input, status: "prepared", title: metadata.title, doi, detail: [call] }, by);
    results.push({
      input, title: metadata.title, authors: metadata.authors.slice(0, 3), year: metadata.year, action: "add",
      pdf: open_access?.available ? `free copy (${open_access.source}${open_access.version ? `, ${open_access.version}` : ""})` : "none known: filed without a PDF unless zotero-mcp finds one",
      ...(arxivPdf ? { follow_up: `If the new item has no PDF, attach the preprint: zotero_attach_file(item_key=<the new item>, url="${arxivPdf}").` } : {}),
    });
  }
  return {
    collection, calls, papers: results,
    then: calls.length
      ? `Make each call with zotero-mcp (the portal names it zotero_zotero_add_item / zotero_zotero_attach_file) once the owner approves. papers-mcp indexes the new PDFs at its next refresh${s.config.refreshSeconds > 0 ? ` (every ${Math.round(s.config.refreshSeconds / 60)} minutes)` : ""}, or at once with the refresh tool.`
      : "Nothing to file.",
  };
}

interface MissingRow { key: string; citekey: string | null; title: string; year: number | null; item_type: string; doi: string | null }

/** Paper items in Zotero with no stored PDF, leaving out those skipped. */
function missingPdf(s: Stores): MissingRow[] {
  const skipped = new Set((s.data.prepare("SELECT ident FROM intake WHERE status = 'skipped'").pluck().all() as string[]));
  const rows = s.db.prepare(`SELECT i.key, i.citekey, i.title, i.year, i.item_type, i.doi FROM items i WHERE i.trashed = 0 AND NOT EXISTS (
      SELECT 1 FROM attachments a WHERE a.parent_key = i.key AND a.trashed = 0 AND a.content_type = 'application/pdf' AND a.link_mode IN ('imported_file', 'imported_url'))
    ORDER BY i.year DESC, i.title`).all() as MissingRow[];
  return rows.filter((r) => !skipped.has(`zotero:${r.key}`) && !(r.doi && skipped.has(`doi:${normalizeDoi(r.doi)?.toLowerCase()}`)));
}

/**
 * The prepared filings whose paper is now in Zotero with a PDF (ident → item key), matched by item key, DOI,
 * arXiv id, or PMID. With write, they are marked filed; the intake page only leaves them out.
 */
function reconcile(s: Stores, write: boolean): Map<string, string> {
  const done = new Map<string, string>();
  const pending = s.data.prepare("SELECT ident, doi, item_key FROM intake WHERE status = 'prepared' AND ident NOT LIKE 'calibre:%' AND ident NOT LIKE 'upload:%'").all() as { ident: string; doi: string | null; item_key: string | null }[];
  for (const p of pending) {
    const item = p.item_key ? (s.db.prepare(`SELECT ${ITEM_COLUMNS} FROM items WHERE key = ? AND trashed = 0`).get(p.item_key) as ItemRow | undefined) ?? null
      : libraryMatch(s, { ...identFields(p.ident), ...(p.doi ? { doi: p.doi } : {}) });
    if (item && pdfsOf(s, item).length) done.set(p.ident, item.key);
  }
  if (write) {
    const mark = s.data.prepare("UPDATE intake SET status = 'filed', item_key = ?, updated_at = ? WHERE ident = ?");
    s.data.transaction(() => { for (const [ident, key] of done) mark.run(key, now(), ident); })();
  }
  return done;
}

export interface WorklistArgs { check_open_access?: boolean; limit?: number }

/** intake_worklist: what's waiting. Papers in Zotero without a PDF (by whether a free copy exists), and lookups waiting on a person. */
export async function intakeWorklist(s: Stores, args: WorklistArgs = {}, write = true) {
  const limit = args.limit ?? 25;
  const filed = reconcile(s, write);
  const missing = missingPdf(s);
  let checked = 0;
  let checkError: string | undefined;
  if (args.check_open_access) {
    const stale = new Date(Date.now() - OA_TTL_DAYS * 86_400_000).toISOString();
    const due = [...new Set(missing.map((m) => normalizeDoi(m.doi)).filter((d): d is string => Boolean(d)))].filter((d) => {
      const c = cachedOa(s, d);
      return !c || c.checked_at < stale;
    });
    try {
      const found = await openAccessForDois(due, lookupConfig(s));
      s.db.transaction(() => {
        for (const d of due) storeOa(s, d, found.get(d.toLowerCase()) ?? null);
      })();
      checked = due.length;
    } catch (error) {
      if (!(error instanceof LookupError)) throw error;
      checkError = error.message;
    }
  }
  const groups = { free_copy: [] as Record<string, unknown>[], no_free_copy: [] as Record<string, unknown>[], not_checked: [] as Record<string, unknown>[], no_doi: [] as Record<string, unknown>[] };
  for (const m of missing) {
    const doi = normalizeDoi(m.doi);
    const row = { paper: m.key, citekey: m.citekey, title: m.title, year: m.year, item_type: m.item_type, doi };
    if (!doi) groups.no_doi.push(row);
    else {
      const oa = cachedOa(s, doi);
      if (!oa) groups.not_checked.push(row);
      else if (oa.available) groups.free_copy.push({ ...row, pdf: oa.pdf_url ?? oa.landing_url, version: oa.version, license: oa.license, checked: oa.checked_at.slice(0, 10) });
      else groups.no_free_copy.push({ ...row, checked: oa.checked_at.slice(0, 10) });
    }
  }
  const waiting = s.data.prepare("SELECT ident, input, status, title, doi, item_key, detail, updated_at FROM intake WHERE status IN ('confirm', 'not_found', 'prepared') AND ident NOT LIKE 'calibre:%' AND ident NOT LIKE 'upload:%' ORDER BY updated_at DESC")
    .all() as { ident: string; input: string; status: string; title: string | null; doi: string | null; item_key: string | null; detail: string | null; updated_at: string }[];
  const lookups = waiting.filter((w) => !filed.has(w.ident)).map((w) => ({
    input: w.input, status: w.status, title: w.title, doi: w.doi, paper: w.item_key, updated: w.updated_at.slice(0, 10),
    ...(w.status === "confirm" && w.detail ? { candidates: (JSON.parse(w.detail) as Metadata[]).slice(0, 3).map((c) => ({ doi: c.doi, title: c.title, year: c.year, venue: c.venue, score: c.score })) } : {}),
  }));
  const counts = Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.length]));
  return {
    missing_pdf: {
      counts,
      ...(args.check_open_access ? { checked_now: checked } : {}),
      ...(checkError ? { check_error: checkError } : {}),
      ...(counts.not_checked ? { hint: "check_open_access: true asks OpenAlex about the DOIs not checked in 30 days (50 per request)." } : {}),
      free_copy: groups.free_copy.slice(0, limit), no_free_copy: groups.no_free_copy.slice(0, limit), not_checked: groups.not_checked.slice(0, limit), no_doi: groups.no_doi.slice(0, limit),
    },
    lookups: { counts: countBy(lookups.map((l) => l.status)), items: lookups.slice(0, limit) },
    next: groups.free_copy.length
      ? `file_paper with the free_copy papers' keys prepares the calls that attach their PDFs (${groups.free_copy.length} ready). file_paper with skip: true takes a paper off this list.`
      : "file_paper with skip: true takes a paper off this list.",
  };
}

function countBy(values: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const v of values) out[v] = (out[v] ?? 0) + 1;
  return out;
}

const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

/** The intake page's body (src/web/admin.ts frames it): the worklist to read. It changes nothing; an agent files what the owner approves. */
export async function intakePage(s: Stores): Promise<string> {
  const w = await intakeWorklist(s, { limit: 500 }, false);
  const m = w.missing_pdf;
  const table = (rows: Record<string, unknown>[], extra?: (r: Record<string, unknown>) => string) => rows.length
    ? `<table><thead><tr><th>Paper</th><th>Year</th><th>Title</th><th>DOI</th>${extra ? "<th></th>" : ""}</tr></thead><tbody>${rows.map((r) =>
      `<tr><td><code>${esc(r.citekey ?? r.paper)}</code></td><td>${esc(r.year)}</td><td>${esc(r.title)}</td><td>${r.doi ? `<a href="https://doi.org/${esc(r.doi)}">${esc(r.doi)}</a>` : ""}</td>${extra ? `<td>${extra(r)}</td>` : ""}</tr>`).join("")}</tbody></table>`
    : '<p class="empty">None.</p>';
  const section = (title: string, intro: string, rows: Record<string, unknown>[], extra?: (r: Record<string, unknown>) => string) =>
    `<section><h2>${esc(title)} <span class="count">${rows.length}</span></h2><p>${intro}</p>${table(rows, extra)}</section>`;
  const lookups = w.lookups.items;
  return `<h1>Intake</h1>
<p class="how">This page changes nothing. To file, ask an agent: <em>file_paper</em> prepares the zotero-mcp calls for the papers you name, and the agent makes them once you approve. <em>file_paper</em> with skip takes a paper off this list. Open-access checks are as of the last <em>intake_worklist</em> run with check_open_access.</p>
${section("Free copy found", "In Zotero without a PDF; a free copy exists.", m.free_copy, (r) => r.pdf ? `<a href="${esc(r.pdf)}">PDF</a> ${esc(r.version ?? "")}` : "")}
${section("Not checked yet", "In Zotero without a PDF, with a DOI not checked for a free copy in 30 days.", m.not_checked)}
${section("No free copy known", "A person supplies the PDF (Paperless, a library, the author).", m.no_free_copy, (r) => `checked ${esc(r.checked)}`)}
${section("No DOI", "In Zotero without a PDF or a DOI.", m.no_doi)}
${uploadSection(s)}
${calibreSection(s)}
<section><h2>Lookups <span class="count">${lookups.length}</span></h2><p>References waiting on a person to confirm a match, identifiers with no record, and filings prepared but not yet in Zotero with a PDF.</p>
${lookups.length ? `<table><thead><tr><th>Status</th><th>Input</th><th>Title or candidates</th><th>Updated</th></tr></thead><tbody>${lookups.map((l) =>
    `<tr><td>${esc(l.status)}</td><td>${esc(l.input)}</td><td>${l.candidates ? l.candidates.map((c) => `${esc(c.title)} (${esc(c.year)}) <code>${esc(c.doi)}</code>`).join("<br>") : esc(l.title)}</td><td>${esc(l.updated)}</td></tr>`).join("")}</tbody></table>` : '<p class="empty">None.</p>'}
</section>`;
}

/** The Calibre migration's records (src/calibre.ts), grouped by where each stands. */
function calibreSection(s: Stores): string {
  const w = calibreWorklist(s, { limit: 5000 });
  if (!w.total && !w.returned) {
    return `<section><h2>From Calibre</h2><p class="empty">${w.error ? `Not copied: ${esc(w.error)}` : "corpus-mcp lists no Calibre records that look like papers yet."}</p></section>`;
  }
  const order = ["confirm", "match", "add", "attach", "prepared", "in_zotero_not_paper", "filed"] as const;
  const label: Record<string, string> = {
    confirm: "Waiting on a person", match: "No identifier", add: "To add", attach: "To attach", prepared: "Prepared", in_zotero_not_paper: "In Zotero, not a paper", filed: "Filed",
  };
  const rows = order.flatMap((state) => w.records.filter((r) => r.state === state));
  return `<section><h2>From Calibre <span class="count">${w.total}</span></h2>
<p>Records corpus-mcp says look like papers. Ask an agent to <em>file_calibre_papers</em> a batch: it prepares the zotero-mcp calls for you to approve. ${Object.entries(w.counts).map(([k, n]) => `${esc(label[k] ?? k)}: ${n}`).join(" · ")}${w.returned ? ` · Returned as books: ${w.returned}` : ""}</p>
<table><thead><tr><th>State</th><th>Record</th><th>Title</th><th>Identifier</th><th>Signals</th></tr></thead><tbody>${rows.map((r) =>
    `<tr><td>${esc(label[r.state] ?? r.state)}</td><td><code>${esc(r.book_id)}</code></td><td>${esc(r.title)}${r.authors.length ? `<div class="note">${esc(r.authors.join("; "))}${r.year ? ` · ${esc(r.year)}` : ""}${r.pages ? ` · ${esc(r.pages)} pp.` : ""}</div>` : ""}${r.paper ? `<div class="note">Zotero <code>${esc(r.citekey ?? r.paper)}</code></div>` : ""}${"candidates" in r && r.candidates ? `<div class="note">${r.candidates.map((c) => `${esc(c.title)} (${esc(c.year)}) <code>${esc(c.doi)}</code>`).join("<br>")}</div>` : ""}</td><td>${r.identifier ? `<code>${esc(r.identifier)}</code>` : ""}</td><td>${esc(r.signals.join(", "))}</td></tr>`).join("")}</tbody></table></section>`;
}

/** The upload-paper folder's PDFs (src/uploads.ts), grouped by where each stands. */
function uploadSection(s: Stores): string {
  const w = uploadWorklist(s, { limit: 5000 });
  // Unreadable folder: the rows are from the last scan and can't be served, so none is listed as actionable.
  if (!w.total || w.error) {
    return `<section><h2>From upload-paper</h2><p class="empty">${w.error ? `Not scanned: ${esc(w.error)}` : s.config.uploadDir ? "No PDFs in the folder." : "The folder is off (PAPERS_UPLOAD_DIR)."}</p></section>`;
  }
  const label: Record<string, string> = {
    confirm: "Waiting on a person", match: "No identifier", add: "To add", attach: "To attach", prepared: "Prepared", in_zotero: "In Zotero with a PDF",
    filed: "Filed: clear from the folder", skipped: "Skipped", unreadable: "Unreadable",
  };
  const order = ["confirm", "match", "add", "attach", "prepared", "unreadable", "in_zotero", "filed", "skipped"];
  const rows = order.flatMap((state) => w.files.filter((f) => f.state === state));
  return `<section><h2>From upload-paper <span class="count">${w.total}</span></h2>
<p>PDFs you put in the folder. Ask an agent to <em>file_uploads</em> a batch: it prepares the zotero-mcp calls for you to approve. ${Object.entries(w.counts).map(([k, n]) => `${esc(label[k] ?? k)}: ${n}`).join(" · ")}</p>
<table><thead><tr><th>State</th><th>File</th><th>Identifier</th><th>Zotero</th></tr></thead><tbody>${rows.map((f) =>
    `<tr><td>${esc(label[f.state] ?? f.state)}</td><td>${esc(f.path)}${f.pages ? `<div class="note">${esc(f.pages)} pp.</div>` : ""}${f.error ? `<div class="note">${esc(f.error)}</div>` : ""}${"candidates" in f && f.candidates ? `<div class="note">${f.candidates.map((c) => `${esc(c.title)} (${esc(c.year)}) <code>${esc(c.doi)}</code>`).join("<br>")}</div>` : ""}</td><td>${f.identifier ? `<code>${esc(f.identifier)}</code>` : ""}</td><td>${"paper" in f && f.paper ? `<code>${esc(f.citekey ?? f.paper)}</code>` : ""}</td></tr>`).join("")}</tbody></table></section>`;
}
