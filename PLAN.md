# papers-mcp plan

papers-mcp lets an agent search, read, and cite scholarly papers: journal
articles, conference papers, reports, preprints, and theses. They are other
people's papers, mostly freely available copies kept for convenient access
while researching; the owner has no published papers of their own. It also brings
papers into the library: from an identifier (DOI, arXiv id, PubMed id, or a
pasted reference), from scans in Paperless-ngx, and from papers that are now
in Calibre, which all move here (stage 6).

It is to Zotero what corpus-mcp is to Calibre. Zotero stays the catalogue,
keeps the citation record, and stores the files. papers-mcp keeps an index
it can always rebuild from those files.

## Why

Papers have been a chicken-and-egg problem. A paper is not worth adding until
it can be searched and cited, and a search is not worth building until there
are papers to search. On 2026-12-06 the Zotero library held 182 journal
articles, 18 reports, and 3 conference papers, and 368 attachments of all
kinds (holdings-mcp's `/api/zotero/stats`). zotero-mcp reads one attachment
at a time (`get_item_fulltext`, `read_pdf_pages`), and nothing searches the
text of every paper the way corpus-mcp's `search_corpus` searches every book.
corpus-mcp cites everything as a book, so the papers that are in Calibre are
cited without their journal, volume, or DOI (corpus-mcp PLAN.md, *Scholarly
papers*).

## Who owns what

This adds a row to holdings-mcp's ownership table:

| Service | Owns | Does not own |
|---|---|---|
| **papers-mcp** | The text index of papers' files; reading, rendering, and verifying passages in papers; finding a paper's metadata and open-access PDF from an identifier; the intake queue (identifiers, Paperless, Calibre) | Bibliographic records and files (Zotero); writes to Zotero, which go through zotero-mcp; quotes (quote-mcp) |

## Decisions

| | |
|---|---|
| Name | `papers-mcp`. Suite servers are named for what they hold. "research-mcp" would overlap holdings-mcp, the front door for finding any work; "scholar-mcp" reads as a Google Scholar client. |
| Scope | Zotero items of the paper types (`journalArticle`, `conferencePaper`, `report`, `preprint`, `thesis`, `bookSection`) with a PDF attachment. Books stay with corpus-mcp. `manuscript` is left out, every such item (decided 2026-12-06): the owner's own unpublished essays and position papers stay out of papers-mcp for now, and there is no "drafts" or "own work" feature. (The library has no `manuscript` items as of 2026-12-06.) |
| Never published | Freely available isn't public domain: most of these papers are under copyright. papers-mcp never publishes a paper's text or files. The public catalogue (see *Pages*) carries bibliographic details only, and is off unless turned on. Everything else answers on the LAN and through Cloudflare Access, and the tests use made-up PDFs. |
| Subjects | Optional. Classifying a paper by subject helps searching but is never required: an untagged paper is fully searchable, readable, and citable, and intake never waits on it. See *Subjects*. |
| Identity | The Zotero item is the paper. A PDF is a copy of it, wherever it lives, as for books (Zotero item = edition, Calibre UUID = copy). No new ids. |
| Text sources | 1. Zotero attachments (stored files, not linked files). 2. Paperless-ngx documents tagged as papers, which become Zotero attachments on intake. |
| One home for papers | Decided 2026-12-06: Zotero, with papers-mcp's index, is the only home for papers. The papers now in Calibre move here in a planned migration (stage 6), not one at a time whenever someone chooses; after it, corpus-mcp holds books only. A paper's PDF opens in Zotero's reader (annotations) and its text in papers-mcp's Reader; a page-image view in papers-mcp (from `render_page`) can stand in for Calibre's viewer if it's missed. |
| Writes | None directly. zotero-mcp stays the one path that writes to Zotero: papers-mcp prepares a filing (item metadata, the PDF, the staging collection) and sends it through zotero-mcp's LAN endpoint once a person approves it, or returns the ready calls to an agent. It never writes to Paperless or Calibre. |
| File storage | Zotero file sync uses WebDAV on a LAN LXC (`zotero-webdav.localdomain`). See *Zotero file storage*. |
| Index | SQLite with FTS5, derived from the files and rebuildable. A small `data.db` for what can't be rebuilt: pinned page labels and the intake queue's decisions. |
| Shared code | PDF text extraction (MuPDF WASM), printed page labels, chunking, and the web Reader move out of corpus-mcp into a shared package in corpus-mcp's `packages/`, as `@jmajerus/citekey` did. Both servers use it; neither copies it. |
| Runtime | A systemd service on its own LXC (`papers-mcp.localdomain`, port 8000), with its own Cloudflare Access application, added to the Authoring MCP portal. Same `authoring` login as the other LXCs. |
| Language | TypeScript on Node 22, `better-sqlite3`, as the rest of the suite. |

## Zotero file storage

Decided 2026-12-06: Zotero file sync uses WebDAV on a LAN LXC,
`zotero-webdav.localdomain`. papers-mcp needs read access to every stored
attachment, and people need Zotero's reader on every device.

| | |
|---|---|
| Server | Apache with `mod_dav` on its own LXC. Zotero keeps a `<key>.zip` and a `<key>.prop` per attachment in the `zotero/` folder. |
| papers-mcp | Reads the folder over the LAN with a read-only login, fetching only the files whose ETag has changed. |
| zotero-mcp | Reads and writes the folder with Zotero's login. It already downloads attachments from WebDAV and uploads the ones it attaches. |
| Devices | Desktop and the iOS/Android apps, through the tunnel hostname `zotero-webdav.majerus.us` with WebDAV basic auth. Cloudflare Access can't sit in front of the Zotero apps. The zotero.org web library's reader can't open these files. |
| Cost | Free, with no quota. Files stay on the LAN and in Proxmox backups. |

Papers are the growth area, and a storage quota would put a price on adding
them, which is the problem this server is meant to solve. The LXC, the
server's setup, and the steps for switching Zotero over are in
[docs/zotero-webdav.md](docs/zotero-webdav.md).

## Tools (first draft)

Names follow corpus-mcp's so an agent that knows one knows the other. The
portal prefixes them `papers_`.

- **Find and read.** `search_papers` (full text, with author, year, venue,
  and collection filters), `read_paper` (around a hit, by page range or
  section), `get_paper_outline` (sections and page labels), `render_page`
  (a page as an image, for figures, tables, and equations).
- **Cite.** `cite_passage`: CSL JSON from Zotero's record (its real type,
  container title, volume, issue, page range, DOI) and a locator with the
  printed page. A journal paper's first page is often page 347 of the issue,
  so printed page labels matter more here than for books.
- **Bring in.** `identify_paper` (an identifier or reference in, metadata
  and open-access PDF candidates out; nothing filed), `file_paper` (files
  it into the Zotero staging collection through zotero-mcp, with its PDF),
  `intake_worklist` (what's waiting: Paperless documents, Calibre papers,
  failed lookups).
- `status`, as every suite server has.

Quotes stay in quote-mcp. Its `add_quote` checks a quote's words against
papers-mcp's text for a work that is a paper, as it does against corpus-mcp
for a book.

## Intake

Every route ends the same way: a Zotero item in the staging collection, its
PDF attached, the paper indexed.

1. **By identifier.** A DOI goes to Crossref, with OpenAlex as a fallback and
   for abstracts; an arXiv id to arXiv; a PubMed id to PubMed. A pasted
   reference goes to Crossref's bibliographic search, and a person confirms
   the match. The PDF comes from Unpaywall (open-access copies) or arXiv. When
   no free copy exists, the item is filed without a PDF and listed for a
   person to supply one.
2. **From Paperless-ngx** (`paperless-ngx.localdomain`). Only documents with
   the papers tag or document type are read, through the REST API with a
   read-only token. Everything else in Paperless stays invisible. papers-mcp
   finds the DOI in Paperless's OCR text, looks it up as in route 1, and
   attaches Paperless's archived PDF (PDF/A with its text layer) to the Zotero
   item. It copies the file rather than linking to Paperless, because Zotero's
   reader and annotations need a stored file. A scan with no DOI, often an
   older paper, goes to a person to confirm a title-and-author match.
3. **From Calibre, by migration** (stage 6). corpus-mcp marks the Calibre
   records that look like papers (corpus-mcp PLAN.md, *Scholarly papers*,
   stage 1). The intake page lists them with a lookup ready, and they are
   filed in batches. Filing one copies the file to Zotero. Removing the
   Calibre copy is a separate step in corpus-mcp, done by a person. Until a
   paper moves, corpus-mcp keeps searching it and cites it with the matched
   Zotero record, so nothing breaks mid-migration.
4. **From the upload-paper folder** (added 2026-12-07). The owner sorts new
   files into sibling folders on the Synology: `upload-paper` for papers,
   `upload-book` for books (corpus-mcp's), and `upload` for anything unsorted.
   A file in `upload-paper` is a paper by the owner's say-so, so nothing
   guesses paper or book; it is still matched. Its DOI or arXiv id is read from
   its first pages and accepted when the record's title is printed there;
   otherwise a person confirms. papers-mcp mounts the folder
   (`/mnt/upload-paper` in CT 129; read-write since 2026-12-07, so the
   intake page can upload into it), only ever adds files, knows a file is
   filed when an indexed Zotero PDF has its SHA-256, and leaves clearing the
   folder to the owner.

An admin intake page shows the queue from all four routes, each with its
match, its PDF source, and Approve / Skip. Decided 2026-12-07: for the
upload-paper and Calibre routes, the page files. Look up shows what filing
each would do; File in Zotero has papers-mcp make the prepared calls through
zotero-mcp's MCP endpoint on the LAN, the click being the owner's approval.
zotero-mcp is still the only thing that writes to Zotero.

## Reading

Convenient reading weighs as much as citing, so the papers list and read
view come right after intake (stage 3). Zotero's own reader is the place to read and annotate a paper. papers-mcp
adds the web Reader from the shared package: a paper's text a few pages at a
time, with jump-to-page, sections, saved quotes highlighted, and
select-to-save-quote. That is what makes saving quotes from papers as easy
as from books. A papers list (search, filter by collection, tag, year, and
venue) links to both readers.

## Subjects

A later, optional stage, not part of stages 1 and 2. When papers get
subjects, they use the same controlled vocabulary corpus-mcp uses for books
(the living taxonomy's term ids), so one subject brings up books and papers
together. Subjects go into Zotero as tags through zotero-mcp, proposed by an
agent and approved by a person, as the books' categories are. Zotero
collections stay the owner's own way of grouping papers, untouched by this.

## Pages

Decided 2026-12-06: papers-mcp has an admin area and a public catalogue, as
its sibling servers do.

- **Admin** (`/admin` on the main port, the LAN or Cloudflare Access): a
  dashboard (counts, the last sync and index, errors, intake, the catalogue),
  every paper with its PDFs' state and page-label source, and the intake
  worklist. Read only: changes go through the MCP tools. Stage 3 added a
  page per paper and the Reader's read view.
- **Public** (its own port, 8001, behind a tunnel hostname with no Access
  application): `/`, `/papers`, `/papers/<key>`, `/site.json`, and the key
  list other sites link by, on corpus-mcp's model. A snapshot builder copies
  only bibliographic details into `public.db`, and the public pages read
  nothing else: no text, page images, PDFs, or whether a PDF is held. Off
  until `PAPERS_PUBLIC=catalogue`. Unlike corpus-mcp, no D1 replica: the
  tunnel serves the LAN listener. See
  [docs/public-site.md](docs/public-site.md).

## Suite integration

- **holdings-mcp.** `find_work` lists papers-mcp as a text holding for a
  Zotero item it has indexed, as it lists corpus-mcp for a Calibre book. It
  learns this from papers-mcp's feed of indexed items, with an ETag, like
  corpus-mcp's books feed.
- **quote-mcp.** `add_quote` verifies quotes against papers-mcp. OCR text
  from scans needs the tolerant matching corpus-mcp added for damaged
  spellings.
- **authoring-suite and portal.** A status row, findings, the portal entry,
  and updates to the source-survey and article skills so a survey searches
  papers as well as books.
- **corpus-mcp.** Its *Scholarly papers* section, item 3, points here.

## Stages

Order decided 2026-12-06: reading moves up to right after stage 2, ahead of
Paperless.

0. **Shared package.** Done: `@jmajerus/pdf-text` 1.0.0 (corpus-mcp PR #54)
   holds the PDF extraction, page labels, chunking, matching, and renders.
   The Reader is still to come; it is needed for stage 3.
1. **Search and cite what's already in Zotero.** File storage set up, the
   index of current attachments, find/read/cite, `status`, the holdings
   feed. As of 2026-12-06 that is 10 PDFs: of the 219 paper items, 10 have
   a stored PDF and 207 have no attachment at all (129 of those have a
   DOI); most of the library's 368 attachments are web snapshots and links.
   So stage 2 is where most papers gain text.
2. **Bring in by identifier.** `identify_paper`, `file_paper`, the intake
   page. With stage 1 this ends the chicken-and-egg: a paper added is a
   paper searchable. It also finds PDFs for papers already in Zotero: an
   item with a DOI and no PDF gets its open-access copy (Unpaywall, arXiv)
   attached through zotero-mcp, after approval, as a new paper's would be.
   Decided 2026-12-06: an agent files. `file_paper` returns the zotero-mcp
   calls and an agent the owner approves makes them, so papers-mcp holds no
   Zotero credential. (Since 2026-12-07 the intake page files uploads and
   Calibre records itself, through zotero-mcp; see route 4.) For papers already in
   Zotero, zotero-mcp's `zotero_attach_file` gained `open_access: true` (fork
   branch `feat/attach-open-access`, on the LAN build). First check, on
   2026-12-06: of the papers without a PDF, 64 have a free copy per OpenAlex,
   57 have none known, 4 DOIs are unknown to OpenAlex.
   Then the pages (see *Pages*): the admin area and the public catalogue.
3. **Reading.** The papers list (search; filter by collection, year, venue,
   and subject when present) and the read view from the shared Reader,
   linking to Zotero's reader too. Built 2026-12-06 on `@jmajerus/reader`
   1.0.0, in the admin area since text is never public, read-only until
   stage 5. Collections come from the Zotero API's `/collections`, which
   holdings-mcp's mirror doesn't serve yet; until it does, the filter is
   hidden. Subjects wait for stage 7.
4. **Paperless.** The tagged-document pull, the OCR path, the confirm step
   for scans with no DOI.
5. **Quotes.** quote-mcp verification against papers, and select-to-save in
   the Reader. Shapes agreed with quote-mcp (2026-12-06), after corpus-mcp's:
   papers-mcp serves `POST /api/verify`, the anchor endpoints and their change
   feed, and `GET /api/papers/items`, which quote-mcp mirrors to send a Zotero
   item's quotes here (built first); papers-mcp asks it to refresh when that
   list changes. quote-mcp then serves a paper's quotes
   for the Reader (`GET /api/papers/quotes?item=`) and saves a selection.
   Built on both sides: the Reader highlights a paper's quotes and saves a
   selection through quote-mcp.
6. **Calibre migration** (decided 2026-12-06: papers have one home; shapes
   agreed with corpus-mcp 2026-12-07, papers-mcp's side in src/calibre.ts). Every
   paper now in Calibre moves to Zotero and papers-mcp:
   1. *Inventory* (corpus-mcp): mark the Calibre records that look like
      papers and list them, with any DOI, arXiv id, ISBN, title, and authors
      it finds and the signals that make it look like a paper, as a LAN feed
      papers-mcp reads (`GET /api/papers/candidates`, with an ETag). A count
      comes first, once corpus-mcp's DOI/arXiv scan exists.
   2. *Match* (papers-mcp): look each one up. One already in Zotero gets the
      Calibre PDF attached if it has none; the rest are new Zotero items. A
      record with no identifier goes to a person to confirm a title-and-author
      match, as Paperless scans do. Calibre records that turn out to be books
      are sent back to stay in corpus-mcp.
   3. *File in batches* through zotero-mcp, each batch approved by the owner,
      as stage 2's filings are.
   4. *Check*: every moved paper is indexed here, and its citekeys and saved
      quotes still resolve through holdings-mcp (quote-mcp keeps a quote's
      work key; holdings-mcp's old keys keep resolving).
   5. *Retire the Calibre copies* (corpus-mcp): papers-mcp serves
      `GET /api/papers/filed` on the LAN (`{ calibre_uuid, zotero_key,
      indexed_at }` per paper filed from Calibre and indexed here), since
      only papers-mcp knows when that's done. corpus-mcp reads it and marks
      the record retired: still citable through its Zotero match, but out of
      search. Removing it from Calibre stays the owner's step.
   Done when the inventory's papers are all filed or sent back, and
   corpus-mcp holds books only.
7. **Subjects** (optional). Proposed living-taxonomy terms, approved and
   written to Zotero as tags through zotero-mcp; a subject filter in search
   and the papers list.

## Open questions

- **Paperless.** The tag or document type that marks a paper, and a
  read-only API token for papers-mcp.
- **Writing through zotero-mcp.** Decided for stage 2: an agent session
  files (see *Stages*). Revisit at stage 4, where a service token for
  server-to-server calls would spare Paperless intake its two steps.
- **Semantic search.** The zotero-mcp fork has `zotero_semantic_search`
  (ChromaDB), which isn't enabled on the LAN server. It finds papers, not
  cited passages. Turn it on alongside stage 1, or add embeddings here later
  if keyword search falls short?
- **Zotero's own full-text cache.** Can `.zotero-ft-cache` (or the Web API's
  fulltext) seed the index for a quick stage 1? Its text has no page
  breaks or printed page labels, so papers-mcp still extracts the PDFs for
  citing.
- **Attachment types.** Index only PDFs first; EPUB and HTML snapshots
  (the 40 web pages) later, if they are cited.
