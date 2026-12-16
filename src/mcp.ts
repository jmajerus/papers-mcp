import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { calibreWorklist, fileCalibrePapers } from "./calibre.js";
import { filePaper, identifyPaper, intakeWorklist } from "./intake.js";
import { fileUploads, uploadWorklist } from "./uploads.js";
import { ToolError, type Stores, citePassage, paperOutline, papersStatus, pinPageLabels, readPaper, renderPaperPage, searchPapers } from "./papers.js";

export const VERSION = "0.12.0";

const INSTRUCTIONS = `Search, read, and cite the scholarly papers in the Zotero library (journal articles, conference papers, reports, preprints, theses, book chapters) by the text of their PDFs. Books are corpus-mcp's.
A paper is its Zotero item: every tool takes its item key, its citekey (with or without @), or zotero:<library>/<key>.
A page has two names: file_page, its 1-based position in the PDF, and page_label, the number printed on it, the one to cite. A journal article's first page is often printed 347, so never pass a printed number as file_page. get_paper_outline's page_labels says where the labels come from (pinned, pdf, inferred from the contents, running heads and folios, zotero_pages, file positions, or unpaginated: pinned so, or made by a converter such as calibre or a browser, with no printed numbers); when they are file positions, check a page with render_page and pin the numbering with pin_page_labels (in another portal), or pin it unpaginated: true when the PDF has no printed page numbers (one converted from a web page or an e-book), so its quotes are cited by section.
Typical flow: search_papers → read_paper around a hit → cite_passage for the CSL JSON item (from the Zotero record) and a locator with the printed pages.
To bring a paper in, with the intake tools in another portal: identify_paper (a DOI, arXiv id, PMID, or pasted reference) → file_paper, which returns the zotero-mcp calls that file it in the staging collection with its free PDF, or attach a free PDF to a paper already in Zotero. Make those calls once the owner approves; papers-mcp indexes the PDF at its next refresh. intake_worklist, in another portal too, lists the papers in Zotero with no PDF and the lookups waiting on a person.
PDFs the owner puts in the upload-paper folder are papers: in another portal, upload_worklist lists them, and file_uploads prepares the zotero-mcp calls that file a batch, for the owner to approve. The owner can also file both from the intake page (/admin/intake).
Papers in Calibre move here in batches: in another portal, calibre_worklist lists the records corpus-mcp says look like papers, and file_calibre_papers prepares the zotero-mcp calls that move a batch, for the owner to approve.
Quotes are kept in quote-mcp; Zotero records are written only through zotero-mcp. This server writes nothing but pinned page numberings and its intake queue.`;

const json = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }] });

async function run(body: () => unknown): Promise<CallToolResult> {
  try {
    const value = await body();
    return typeof value === "string" ? { content: [{ type: "text", text: value }] } : json(value);
  } catch (error) {
    if (error instanceof ToolError) return { isError: true, content: [{ type: "text", text: error.message }] };
    throw error;
  }
}

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const paper = z.string().min(1).describe("The paper: its Zotero item key, citekey, or zotero:<library>/<key>");
const attachment = z.string().optional().describe("One of the paper's PDFs, by attachment key, when it has more than one (default: its first)");
const filePage = (what: string) => z.number().int().min(1).optional().describe(`${what}: the position in the PDF, 1-based (not the printed number)`);
const pageLabel = (what: string) => z.string().min(1).optional().describe(`${what}, by the number printed on the page, instead of file_page`);

export function createServer(s: Stores, accessEmail?: () => string | undefined, refreshNow?: () => Promise<void>): McpServer {
  const server = new McpServer({ name: "papers-mcp", version: VERSION }, { instructions: INSTRUCTIONS });

  server.registerTool("search_papers", {
    title: "Search paper text",
    description: "Full-text search over the text of every indexed paper. Returns ranked passages with the paper (item key, citekey, title, authors, year, venue), file_page (for read_paper and cite_passage), page_label (the printed page to cite), section, and a snippet with matches in «». Words are ANDed; put a phrase in double quotes; end a word with * for a prefix. A word also matches the spelling a PDF that dropped ligature letters gives it (\"diferent\").",
    inputSchema: {
      query: z.string().min(1).describe('Words or "quoted phrases" to find'),
      paper: z.string().optional().describe("Search within one paper"),
      author: z.string().optional().describe("Only papers with a creator whose name contains this"),
      venue: z.string().optional().describe("Only papers whose journal, proceedings, book, or institution contains this"),
      item_type: z.string().optional().describe("A Zotero item type: journalArticle, conferencePaper, report, preprint, thesis, bookSection"),
      year_from: z.number().int().optional(),
      year_to: z.number().int().optional(),
      limit: z.number().int().min(1).max(50).optional().describe("Default 10"),
      advanced: z.boolean().optional().describe("Pass query to SQLite FTS5 unchanged (OR, NOT, NEAR())"),
    },
    annotations: { title: "Search paper text", ...readOnly },
  }, (args) => run(() => searchPapers(s, args)));

  server.registerTool("get_paper_outline", {
    title: "Get paper outline",
    description: "A paper's Zotero metadata, its PDFs (with why one can't be read), and for its PDF: the sections with their file_page and page_label, how far the page labels can be trusted (page_labels: their source, the numbering inferred from the folios with its evidence and the pin that would apply it, and Zotero's page range), and text_quality (letters dropped to ligatures, characters with no text). Read this before quoting a page number from a paper.",
    inputSchema: { paper, attachment },
    annotations: { title: "Get paper outline", ...readOnly },
  }, ({ paper, attachment }) => run(() => paperOutline(s, paper, attachment)));

  server.registerTool("read_paper", {
    title: "Read paper text",
    description: "Contiguous text for a range of pages or one section, with a header per page naming its file_page, page_label (the printed number to cite), and section. Stops at max_chars on a page boundary and says where to continue.",
    inputSchema: {
      paper, attachment,
      file_page: filePage("First page to read (default 1)"),
      end_file_page: filePage("Last page, inclusive (default file_page)"),
      page_label: pageLabel("First page"),
      end_page_label: pageLabel("Last page"),
      section: z.string().optional().describe("A section title from get_paper_outline, instead of a page range"),
      max_chars: z.number().int().min(500).max(40000).optional().describe("Default 12000"),
    },
    annotations: { title: "Read paper text", ...readOnly },
  }, (args) => run(() => readPaper(s, args)));

  server.registerTool("render_page", {
    title: "Render paper page",
    description: "A PNG of one page of a paper's PDF, for figures, tables, and equations the text garbles, and to check a printed page number.",
    inputSchema: { paper, attachment, file_page: filePage("The page"), page_label: pageLabel("The page"), scale: z.number().min(0.5).max(3).optional().describe("Zoom (default 1.5)") },
    annotations: { title: "Render paper page", ...readOnly },
  }, async (args) => {
    try {
      const { image, caption } = await renderPaperPage(s, args);
      return { content: [{ type: "image", data: image.png, mimeType: "image/png" }, { type: "text", text: caption }] };
    } catch (error) {
      if (error instanceof ToolError) return { isError: true, content: [{ type: "text", text: error.message }] };
      throw error;
    }
  });

  server.registerTool("cite_passage", {
    title: "Cite a paper",
    description: "A paper's citation: the CSL JSON item from its Zotero record (its real type, container title, volume, issue, page range, DOI; id is the citekey), and for a page range a CSL locator ({ label: \"page\", locator: \"349–350\" }) from the printed page labels, with the position (file_page, page_label, section, label_source). Name the pages by file_page (from search_papers or read_paper) or by page_label; a label on more than one page is refused. A PDF whose labels are only file positions (label_source file) or that has no printed pages (unpaginated) gets no locator and no page_label: cite it by section. warnings say why, and when a label was inferred.",
    inputSchema: {
      paper, attachment,
      file_page: filePage("Where the cited passage starts"),
      end_file_page: filePage("Where it ends, if it spans pages"),
      page_label: pageLabel("Where it starts"),
      end_page_label: pageLabel("Where it ends"),
    },
    annotations: { title: "Cite a paper", ...readOnly, openWorldHint: true },
  }, (args) => run(() => citePassage(s, args)));

  server.registerTool("pin_page_labels", {
    title: "Pin a paper's page numbering",
    description: "Record a PDF's printed page numbering when page_label is wrong (get_paper_outline says where labels come from and suggests a pin). Give a file_page and the number printed on it (check with render_page); the numbering counts on from there, arabic or roman as given. ranges takes several numberings, each running to the next. unpaginated: true says the PDF has no printed page numbers at all (one converted from a web page or an e-book): its pages lose their page_label and quotes from it are cited by section. Applies at once to every page_label of that PDF; kept for that file, so a replaced PDF needs checking again. clear: true goes back to the labels papers-mcp works out itself.",
    inputSchema: {
      paper, attachment,
      file_page: z.number().int().min(1).optional().describe("A file page whose printed number you checked"),
      page_label: z.string().min(1).optional().describe("The number printed on it: \"347\", or roman \"xii\""),
      ranges: z.array(z.object({ file_page: z.number().int().min(1), page_label: z.string().min(1) })).optional().describe("Several numberings instead of file_page and page_label"),
      clear: z.boolean().optional().describe("Remove the pinned numbering"),
      unpaginated: z.boolean().optional().describe("Mark this PDF as having no citable printed page numbers (e.g. converted from an EPUB or web page); quotes from it are cited by chapter/section instead. Not with ranges, file_page and page_label, or clear"),
    },
    annotations: { title: "Pin a paper's page numbering", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (args) => run(() => pinPageLabels(s, args, accessEmail?.())));

  const intakeWrite = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

  server.registerTool("identify_paper", {
    title: "Identify a paper",
    description: "Look a paper up by a DOI, arXiv id, PubMed id (or a link to one), or a pasted reference. Returns its metadata (Crossref, OpenAlex, arXiv, or PubMed), whether Zotero already has it and with a PDF, whether a free copy exists (OpenAlex, or Unpaywall), and what file_paper would do. A pasted reference returns Crossref's candidates for a person to choose from. Files nothing; a reference or identifier with no match is kept on the intake worklist.",
    inputSchema: { input: z.string().min(1).max(2000).describe('A DOI ("10.1145/3708319", a doi.org link), arXiv id ("2101.00001", arXiv:…, an arxiv.org link), PMID ("PMID 12345678"), or a pasted reference') },
    annotations: { title: "Identify a paper", ...intakeWrite },
  }, ({ input }) => run(() => identifyPaper(s, input, accessEmail?.())));

  server.registerTool("file_paper", {
    title: "Prepare filing calls",
    description: `Prepare the zotero-mcp calls that bring papers in: for a paper not in Zotero, zotero_add_item into the staging collection ("${s.config.stagingCollection}") with its free PDF (if_exists: "file", so a duplicate is never made); for a paper in Zotero without a PDF (by item key, citekey, or identifier), zotero_attach_file with open_access: true and a readable filename ("Author - Year - Title.pdf"). A new paper's result has a citekey and a citekey_call to make after its zotero_add_item (unless that reports it already in the library); an attach to a paper without a citekey includes the zotero_update_item that gives it one. papers-mcp doesn't write to Zotero: show the owner what will be filed, then make the returned calls with zotero-mcp. A pasted reference is never filed until a person confirms its DOI; books are refused. skip: true takes the papers off the intake worklist instead.`,
    inputSchema: {
      papers: z.array(z.string().min(1).max(2000)).min(1).max(50).describe("DOIs, arXiv ids, PMIDs, or Zotero item keys / citekeys of papers already in Zotero"),
      collection: z.string().optional().describe(`A Zotero collection path instead of "${s.config.stagingCollection}"`),
      skip: z.boolean().optional().describe("Record these as not to be filed, so the worklist stops listing them"),
      reason: z.string().max(500).optional().describe("Why they are skipped"),
    },
    annotations: { title: "Prepare filing calls", ...intakeWrite },
  }, (args) => run(() => filePaper(s, args, accessEmail?.())));

  server.registerTool("intake_worklist", {
    title: "Intake worklist",
    description: "What's waiting to come in: the papers in Zotero with no PDF, grouped by whether a free copy exists (free_copy, no_free_copy, not_checked, no_doi), and the lookups waiting on a person (references to confirm, identifiers with no record, filings prepared but not yet in Zotero with a PDF). check_open_access: true asks OpenAlex about DOIs not checked in 30 days first. The same list is on the /admin/intake page.",
    inputSchema: {
      check_open_access: z.boolean().optional().describe("Check the DOIs not checked in 30 days for a free copy first (50 per OpenAlex request)"),
      limit: z.number().int().min(1).max(500).optional().describe("Most papers per group (default 25)"),
    },
    annotations: { title: "Intake worklist", ...intakeWrite },
  }, (args) => run(() => intakeWorklist(s, args)));

  server.registerTool("upload_worklist", {
    title: "upload-paper worklist",
    description: "The PDFs in the upload-paper folder, read at each refresh, with where each stands: add (a DOI or arXiv id on its first pages, not in Zotero), attach (Zotero has the paper without a PDF), match (no identifier: a person confirms a match), confirm (candidates waiting on a person), prepared (calls handed out), in_zotero (Zotero has the paper with a PDF already), filed (this very file is now an indexed Zotero PDF: the owner can clear it from the folder), skipped, unreadable. The same list is on the /admin/intake page.",
    inputSchema: {
      state: z.enum(["add", "attach", "match", "confirm", "prepared", "in_zotero", "filed", "skipped", "unreadable"]).optional().describe("Only files in this state"),
      limit: z.number().int().min(1).max(1000).optional().describe("Most files (default 50)"),
    },
    annotations: { title: "upload-paper worklist", ...readOnly },
  }, (args) => run(() => uploadWorklist(s, args)));

  server.registerTool("file_uploads", {
    title: "Prepare an upload batch",
    description: `Prepare the zotero-mcp calls that file a batch of PDFs from the upload-paper folder, by path or sha256 (from upload_worklist). They are papers by the owner's say-so, so nothing guesses paper or book; each is still matched: its DOI or arXiv id is looked up and accepted when the record's title is printed on the file's first page. Then zotero_add_item into "${s.config.stagingCollection}" with no PDF and zotero_attach_file with the file (downloaded from papers-mcp), or only the attach for a paper Zotero has without a PDF. A paper filed without a citekey gets one papers-mcp mints (author-year-word, as corpus-mcp does for books): a last call, zotero_update_item with fields {citation_key}; for a new item it is marked when: "added", and is skipped when zotero_add_item reports the paper already in the library. Any other file comes back with candidates for a person: pass the chosen DOI as doi with that one file. skip takes files off the list. Show the owner the batch, then make the calls in order once approved; a file already prepared gives the same calls, and one already sent (from the intake page) isn't prepared again.`,
    inputSchema: {
      files: z.array(z.string().min(1).max(1000)).min(1).max(50).describe("Paths in the folder, or sha256s"),
      doi: z.string().max(300).optional().describe("The DOI a person confirmed, for a single file"),
      skip: z.boolean().optional().describe("Take these files off the list instead"),
      reason: z.string().max(500).optional().describe("Why they are skipped"),
      collection: z.string().optional().describe(`A Zotero collection path instead of "${s.config.stagingCollection}"`),
    },
    annotations: { title: "Prepare an upload batch", ...intakeWrite },
  }, (args) => run(() => fileUploads(s, args, accessEmail?.())));

  server.registerTool("calibre_worklist", {
    title: "Calibre migration worklist",
    description: "The Calibre records corpus-mcp says look like papers, each with where it stands: add (not in Zotero; has a DOI or arXiv id on its first pages), attach (in Zotero without a PDF), match (no identifier: a person confirms a match), confirm (candidates waiting on a person), prepared (calls handed out, not yet in Zotero with a PDF), filed (in Zotero with a PDF; corpus-mcp retires the Calibre copy once indexed), in_zotero_not_paper (corpus-mcp matches it to a Zotero item that isn't a paper), returned (kept as a book). The same list is on the /admin/intake page.",
    inputSchema: {
      state: z.enum(["add", "attach", "match", "confirm", "prepared", "filed", "in_zotero_not_paper", "returned"]).optional().describe("Only records in this state"),
      limit: z.number().int().min(1).max(1000).optional().describe("Most records (default 50)"),
    },
    annotations: { title: "Calibre migration worklist", ...readOnly },
  }, (args) => run(() => calibreWorklist(s, args)));

  server.registerTool("file_calibre_papers", {
    title: "Prepare a Calibre batch",
    description: `Prepare the zotero-mcp calls that move a batch of Calibre records to Zotero, by Calibre UUID (from calibre_worklist). A record in Zotero without a PDF gets zotero_attach_file with the Calibre PDF's URL on corpus-mcp. Any other record is looked up by its DOI or arXiv id and, if the record found has the same title, gets three calls: zotero_add_item into "${s.config.stagingCollection}" with no PDF, zotero_attach_file with the Calibre PDF, and zotero_batch_update with set_keys {"Calibre UUID": "<uuid>"}, which writes that line in Extra and keeps the rest. A paper filed without a citekey gets one papers-mcp mints (author-year-word, as corpus-mcp does for books): a last call, zotero_update_item with fields {citation_key}; for a new item it is marked when: "added", and is skipped when zotero_add_item reports the paper already in the library. A record with no identifier, or one whose identifier names another work, comes back with candidates for a person to confirm: pass the chosen DOI as doi with that one record. return_as_book keeps records as books in corpus-mcp. Show the owner the batch, then make the calls in order once approved; a record already prepared gives the same calls, and one already sent (from the intake page) isn't prepared again.`,
    inputSchema: {
      calibre: z.array(z.string().min(1).max(64)).min(1).max(50).describe("Calibre UUIDs of the records in the batch"),
      doi: z.string().max(300).optional().describe("The DOI a person confirmed, for a single record"),
      return_as_book: z.boolean().optional().describe("Keep these records as books in corpus-mcp instead"),
      reason: z.string().max(500).optional().describe("Why they are returned"),
      collection: z.string().optional().describe(`A Zotero collection path instead of "${s.config.stagingCollection}"`),
    },
    annotations: { title: "Prepare a Calibre batch", ...intakeWrite },
  }, (args) => run(() => fileCalibrePapers(s, args, accessEmail?.())));

  if (refreshNow) {
    server.registerTool("refresh", {
      title: "Refresh papers",
      description: "Sync from Zotero and index new or changed PDFs now, rather than at the next scheduled refresh: after filing papers or attaching PDFs through zotero-mcp. Returns status. A PDF zotero-mcp just attached may take a minute to reach the WebDAV server; a missing file is tried again at the next refresh.",
      inputSchema: {},
      annotations: { title: "Refresh papers", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, () => run(async () => {
      await refreshNow();
      return papersStatus(s);
    }));
  }

  server.registerTool("status", {
    title: "Papers status",
    description: "How many papers the library has, how many have a PDF and how many are searchable; each PDF's state (indexed, no_text for a scan with no text layer, missing from the WebDAV server, failed) with the problems listed; where page labels come from; and when Zotero was last synced and the files last indexed, with any errors.",
    inputSchema: {},
    annotations: { title: "Papers status", ...readOnly },
  }, () => run(() => papersStatus(s)));

  return server;
}
