# papers-mcp

An [MCP](https://modelcontextprotocol.io/) server that lets an AI agent search, read, and cite the
scholarly papers in a Zotero library (journal articles, conference papers, reports, preprints, theses,
book chapters) by the text of their PDFs, and cite them with the Zotero record and the page numbers the
paper prints. It also brings papers in: it looks one up by DOI, arXiv id, PMID, or reference, finds its
open-access PDF, and prepares the calls that file it in Zotero through
[zotero-mcp](https://github.com/jmajerus/zotero-mcp), which an agent makes once the owner approves.

It is part of an authoring suite with
[corpus-mcp](https://github.com/jmajerus/corpus-mcp) (books in Calibre),
[holdings-mcp](https://github.com/jmajerus/holdings-mcp) (what is held, in
what form), and [quote-mcp](https://github.com/jmajerus/quote-mcp) (quotes).
Zotero stays the catalogue and stores the files; papers-mcp keeps a full-text
index it can rebuild from them.

The papers are other people's, mostly freely available copies that are still under copyright.
papers-mcp never publishes a paper's text or files: an optional public catalogue lists bibliographic details
only, everything else answers on the LAN and through Cloudflare Access only, and its tests use made-up PDFs. See [PLAN.md](PLAN.md) for the plan and its stages.

## Tools

| Tool | |
|---|---|
| `search_papers` | Full-text search with author, venue, type, and year filters; ranked passages with the printed page |
| `get_paper_outline` | Zotero metadata, the PDF's sections, and where its page labels come from |
| `read_paper` | Text by page range, printed page, or section |
| `render_page` | A page as a PNG, for figures and tables and to check a printed number |
| `cite_passage` | CSL JSON from the Zotero record (through holdings-mcp) and a locator with the printed pages |
| `pin_page_labels` | Record a PDF's printed numbering when the labels are wrong, or that it has none (`unpaginated: true`) |
| `identify_paper` | Metadata for a DOI, arXiv id, PMID, or pasted reference; whether Zotero has it; whether a free PDF exists |
| `file_paper` | The zotero-mcp calls that file papers in the staging collection, or attach a free PDF to a paper already in Zotero |
| `intake_worklist` | Papers in Zotero without a PDF, by whether a free copy exists, and lookups waiting on a person |
| `refresh` | Sync and index now, after filing |
| `status` | Papers, PDFs, what couldn't be read and why, and the last sync and index |

## Page labels

A journal article's first page is often printed 347, so the file position is rarely the page to cite.
Each PDF's labels are decided by [@jmajerus/pdf-text](https://github.com/jmajerus/corpus-mcp/tree/main/packages/pdf-text)'s
`decideLabels`, the decision corpus-mcp makes for books too. In order: a pinned numbering (or a pin that the PDF has
no printed pages); the PDF's own labels (unless they are only 1, 2, 3…); the numbering printed in its contents,
running heads and folios, when enough of it agrees (at least 5 folios, or every page of a shorter PDF; below that it
is offered as a pin to check); Zotero's page range when it spans exactly the file's pages; unpaginated, when a converter
(calibre, wkhtmltopdf, a browser) made it from a reflowable text and nothing above numbers it; else the file
positions, which the tools flag (with a hint to check a page when the PDF names no maker or one that makes both kinds).
A new pdf-text release (`LABEL_RULES` in src/labels.ts) decides every PDF's labels again at the next refresh, from
the stored pages; `papers-mcp labels-dry-run` says beforehand what that would change, with the quotes on each PDF.
When the folios disagree with Zotero's range, the file is often another version than the record (a
preprint, an author manuscript, a translation), and `cite_passage` says so.

## Intake

papers-mcp never writes to Zotero itself: zotero-mcp does. `file_paper` returns `zotero_add_item` calls (into `Papers MCP/Staging`,
with `if_exists: "file"` so nothing is duplicated) and `zotero_attach_file` calls with `open_access: true`
(a [zotero-mcp fork](https://github.com/jmajerus/zotero-mcp/tree/feat/attach-open-access) option that finds an
existing item's free PDF from its DOI). An agent shows the owner what will be filed and makes the calls.
A pasted reference is filed only once a person confirms its DOI. The intake page (`/admin/intake`) shows the
worklist. Its upload-paper and Calibre sections are forms: tick files, **Look up** shows what filing each would do,
and **File selected in Zotero** makes the prepared calls through zotero-mcp's MCP endpoint on the LAN
(`PAPERS_ZOTERO_MCP_URL`, default `http://zotero-mcp.localdomain:8000/mcp`; `off` leaves the calls to an agent).
Pressing it is the owner's approval. Each filing is claimed before its calls are made, so a second press, another
tab, or an agent can't make them again. A call zotero-mcp refuses wasn't made: the filing keeps the calls not yet made,
with the new item's key filled in, and can be filed again. A call cut off on the way may have been made, so that
filing waits for a person, who checks Zotero and then retries it or marks it sent (src/zoteroMcp.ts).

Lookups use Crossref, OpenAlex, arXiv, and PubMed with a generic user agent and no contact details. Setting
`PAPERS_CONTACT_EMAIL` sends one to Crossref and OpenAlex (their faster pools) and turns on Unpaywall, which
requires one.

## Pages

| | Where | What |
|---|---|---|
| Admin | `/admin` on port 8000 (LAN or Cloudflare Access) | Tabs: Dashboard, Papers, Journals, Collections, Upload, Intake, Library health (PDFs not indexed, file-position labels, missing metadata, duplicates), Quotes, Citekeys (proposes keys for papers without one, a key per author to choose from, and writes the ticked ones to Zotero through zotero-mcp; replaces keys that don't follow the rule on request, keeping each old key as a `tex.ids` alias so manuscripts that cite it still build from an exported references.bib), Changes, Sync log, About (settings and the services papers-mcp uses) |
| Reading | `/admin/papers`, `/admin/papers/<key>`, `/admin/papers/<pdf>/read` (same access) | The papers list (search; filter by collection, year, and journal; sort by citekey, title, year, journal, or date added; group by journal), a paper's page with links to Zotero's reader, and the shared Reader over a PDF's text |
| Public | port 8001, when `PAPERS_PUBLIC=catalogue` | The catalogue: `/`, `/papers`, `/papers/<key>`, `/site.json`; bibliographic details only |

See [docs/public-site.md](docs/public-site.md) for what's public and how to turn it on.

The Reader is [`@jmajerus/reader`](https://github.com/jmajerus/corpus-mcp/tree/main/packages/reader), shared with
corpus-mcp: a few pages at a time with their printed numbers and sections, jumps by page and section. It highlights the paper's
quotes from quote-mcp (click one to open the quote in quote-mcp's admin, or drag its ends to lengthen or trim it), and saves a selection there as a new quote,
checked against the paper and recorded as the person signed in (`PAPERS_QUOTE_MCP_URL`, `off` to turn it off). Its page is the only one with a script, allowed by its hash in that page's CSP.
"Show in Zotero" and "Open in Zotero" are `zotero://` links, which Zotero's desktop app opens. The collection filter
needs the Zotero API in use to serve `/collections`; holdings-mcp's mirror doesn't yet, so with it the filter is
hidden.

## Sources

- **Zotero items** through holdings-mcp's read-only mirror of the Zotero Web API on the LAN
  (`PAPERS_ZOTERO_API`), only what changed since the last library version.
- **Files** from Zotero's WebDAV store with a read-only login ([docs/zotero-webdav.md](docs/zotero-webdav.md)),
  only those whose md5 changed, kept for `render_page`.

Settings are listed in [src/config.ts](src/config.ts).

## Running

```bash
npm install
npm run index    # sync and index once, into data/
npm run serve    # MCP at http://localhost:8000/mcp, refreshing every 10 minutes
npm test
```

## Deploying

On its own LXC (`papers-mcp.localdomain`, port 8000), on holdings-mcp's pattern:

```bash
npm run deploy -- --provision   # once: Node 22, the papers user, directories, default settings
npm run deploy -- --env         # copy PAPERS_WEBDAV_PASSWORD and the other settings from .env
npm run deploy                  # build, test, install a release, health-check, roll back on failure
```

On the server, log in as `authoring` and run `papers-mcp status`, `papers-mcp index`,
`papers-mcp reindex`, `papers-mcp publish`, or `papers-mcp labels-dry-run` (read-only). A nightly timer backs up `data.db` (the pinned labels, the intake queue, and quote-mcp's anchors; everything else rebuilds).
On the LAN, `GET /api/holdings/papers` is holdings-mcp's feed of papers with text (with an ETag), and
`POST /api/refresh` syncs and indexes now. For quote-mcp, on the LAN too, `POST /api/verify` checks a quote's words
against a paper, `POST /api/anchors` and `DELETE /api/anchors/<quote_id>` keep where a quote is,
`GET /api/anchors/changes?since=N` numbers every move, and `GET /api/papers/items` lists the papers with text
(src/anchors.ts). When a refresh changes that list, papers-mcp asks quote-mcp to refresh (its `POST /api/refresh`), so a
quote from a paper just indexed is checked against its PDF without waiting for quote-mcp's next import.
Verify and every anchor carry `label_source` (`pinned`, `pdf`, `inferred`, `zotero_pages`, `file`, or `unpaginated`); for `file` and `unpaginated` their `page_label` and `locator` are null, so a file position is never cited as a printed page. For the Calibre migration, each refresh copies corpus-mcp's list of Calibre records that look like
papers (`PAPERS_CORPUS_URL`), the `calibre_worklist` and `file_calibre_papers` tools prepare batches of zotero-mcp calls
for the owner to approve, and `GET /api/papers/filed` tells corpus-mcp which records are filed here (src/calibre.ts). PDFs put in the
`upload-paper` folder (`PAPERS_UPLOAD_DIR`; put there on the NAS or uploaded from the intake page) are papers by the owner's say-so: each refresh reads new
ones for their DOI or arXiv id, `upload_worklist` and `file_uploads` prepare batches the same way, and zotero-mcp
downloads each file from `GET /api/uploads/<sha256>.pdf` (src/uploads.ts). `/admin` is the admin area (on the LAN or through Access). After the first deploy, add a Cloudflare Access application for
the host and add it to the Authoring MCP portal.

## License

[PolyForm Noncommercial 1.0.0](LICENSE.md)
