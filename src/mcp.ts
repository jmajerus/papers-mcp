import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ToolError, type Stores, citePassage, paperOutline, papersStatus, pinPageLabels, readPaper, renderPaperPage, searchPapers } from "./papers.js";

export const VERSION = "0.1.0";

const INSTRUCTIONS = `Search, read, and cite the scholarly papers in the Zotero library (journal articles, conference papers, reports, preprints, theses, book chapters) by the text of their PDFs. Books are corpus-mcp's.
A paper is its Zotero item: every tool takes its item key, its citekey (with or without @), or zotero:<library>/<key>.
A page has two names: file_page, its 1-based position in the PDF, and page_label, the number printed on it, the one to cite. A journal article's first page is often printed 347, so never pass a printed number as file_page. get_paper_outline's page_labels says where the labels come from (pinned, pdf, inferred from the running heads and folios, zotero_pages, or file positions); when they are file positions, check a page with render_page and pin the numbering with pin_page_labels.
Typical flow: search_papers → read_paper around a hit → cite_passage for the CSL JSON item (from the Zotero record) and a locator with the printed pages.
Quotes are kept in quote-mcp; Zotero records are written only through zotero-mcp. This server writes nothing but pinned page numberings.`;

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

export function createServer(s: Stores, accessEmail?: () => string | undefined): McpServer {
  const server = new McpServer({ name: "papers-mcp", version: VERSION }, { instructions: INSTRUCTIONS });

  server.registerTool("search_papers", {
    title: "Search paper text",
    description: "Full-text search over the text of every indexed paper. Returns ranked passages with the paper (item key, citekey, title, authors, year, venue), file_page (for read_paper and cite_passage), page_label (the printed page to cite), section, and a snippet with matches in «». Words are ANDed; put a phrase in double quotes; end a word with * for a prefix. A word also matches the spelling a PDF that dropped ligature letters gives it (\"diferent\").",
    inputSchema: {
      query: z.string().min(1).describe('Words or "quoted phrases" to find'),
      paper: z.string().optional().describe("Search within one paper"),
      author: z.string().optional().describe("Only papers with a creator whose name contains this"),
      venue: z.string().optional().describe("Only papers whose journal, proceedings, book, or institution contains this"),
      item_type: z.string().optional().describe("A Zotero item type: journalArticle, conferencePaper, report, preprint, thesis, bookSection, manuscript"),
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
    description: "A paper's citation: the CSL JSON item from its Zotero record (its real type, container title, volume, issue, page range, DOI; id is the citekey), and for a page range a CSL locator ({ label: \"page\", locator: \"349–350\" }) from the printed page labels, with the position (file_page, page_label, section, label_source). Name the pages by file_page (from search_papers or read_paper) or by page_label; a label on more than one page is refused. warnings say when a label is only a file position or was inferred.",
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
    description: "Record a PDF's printed page numbering when page_label is wrong (get_paper_outline says where labels come from and suggests a pin). Give a file_page and the number printed on it (check with render_page); the numbering counts on from there, arabic or roman as given. ranges takes several numberings, each running to the next. Applies at once to every page_label of that PDF; kept for that file, so a replaced PDF needs checking again. clear: true goes back to the labels papers-mcp works out itself.",
    inputSchema: {
      paper, attachment,
      file_page: z.number().int().min(1).optional().describe("A file page whose printed number you checked"),
      page_label: z.string().min(1).optional().describe("The number printed on it: \"347\", or roman \"xii\""),
      ranges: z.array(z.object({ file_page: z.number().int().min(1), page_label: z.string().min(1) })).optional().describe("Several numberings instead of file_page and page_label"),
      clear: z.boolean().optional().describe("Remove the pinned numbering"),
    },
    annotations: { title: "Pin a paper's page numbering", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (args) => run(() => pinPageLabels(s, args, accessEmail?.())));

  server.registerTool("status", {
    title: "Papers status",
    description: "How many papers the library has, how many have a PDF and how many are searchable; each PDF's state (indexed, no_text for a scan with no text layer, missing from the WebDAV server, failed) with the problems listed; where page labels come from; and when Zotero was last synced and the files last indexed, with any errors.",
    inputSchema: {},
    annotations: { title: "Papers status", ...readOnly },
  }, () => run(() => papersStatus(s)));

  return server;
}
