# The public catalogue

papers-mcp can publish a catalogue of the library's papers: a list of what is there, like corpus-mcp's
catalogue of books ([corpus.majerus.us](https://corpus.majerus.us)) and quote-mcp's site
([quotes.majerus.us](https://quotes.majerus.us)). It's off unless you turn it on.

## What's public

| Public | Never public |
|---|---|
| Title, authors, type, journal or proceedings, volume, issue, page range, year | A paper's text, snippets, and page images |
| DOI (linked to doi.org) and citekey | The PDF, and whether papers-mcp holds one |
| Links to the same work on holdings and other public sites | Page labels, intake, and the admin pages |
| | `/admin`, `/api`, `/mcp`, `/health` |

Most of these papers are under copyright, even when a free copy exists somewhere, so the catalogue lists them and
links to their DOIs; it never serves them. Papers with an excluded tag in Zotero (`PAPERS_EXCLUDE_TAGS`, by
default `private`) are left out.

What's public is decided in one place: the snapshot builder
([`src/public/snapshot.ts`](../src/public/snapshot.ts)) copies only those fields into a separate database,
`public.db`. The public pages ([`src/public/site.ts`](../src/public/site.ts)) read only that file, so they
can't show anything else.

## The pages

| Path | What it shows |
|---|---|
| `/` | Counts by type, a search box, the latest additions, and the other sites |
| `/papers` | Every paper, by author, year, or date added. `?q=` searches titles, authors, venues, citekeys, and DOIs; `?type=` filters by type |
| `/papers/<item key>` | One paper's catalogue entry, with its DOI and links to it elsewhere |
| `/site.json`, `/api/public/citekeys` | For other sites; see below |

Pages can be cached for five minutes, and each has an ETag.

## Linking with other sites

The same scheme as corpus-mcp and quote-mcp. `/site.json` describes this site
(`{ "version": 1, "name", "kind": "papers", "url", "level": "catalogue", "citekeys": "/api/public/citekeys" }`), and
`/api/public/citekeys` maps each paper's citekey and Zotero item key (`users/<id>/<key>`) to its page. Each refresh
fetches the `site.json` and key list of every site in `PAPERS_SITE_LINKS`, and a paper links to a page there that
has the same Zotero item or citekey. A site that can't be reached keeps its last links. Requests stay on that
site's own origin, redirects included. With `PAPERS_PUBLIC_HOLDINGS`, each paper also links to its row on the
holdings site, which lists every copy of the work.

## How it's served

The snapshot is rebuilt after every refresh (every 10 minutes), and only rewritten when the catalogue changed.
`papers-mcp publish` rebuilds it at once.

The catalogue is served at `/` on the main port (8000), as the sibling services serve theirs. Through the tunnel,
its paths (`/`, `/papers`, `/papers/<key>`, `/site.json`, `/api/public/citekeys`, `/favicon.svg`) need no sign-in,
and read only `public.db`. Everything else on the port (`/admin`, `/mcp`, `/health`, the LAN APIs) still needs the
LAN or a verified Cloudflare Access token; a token that's sent must verify even on a public page. On the LAN, or
signed in, the catalogue's pages carry a preview bar with a link to the admin. With the catalogue off, `/`
redirects to `/admin`.

So the public hostname goes to port 8000 with no Access application in front of it, beside the MCP hostname that
has one. `PAPERS_PUBLIC_PORT` can add a listener that serves the catalogue and nothing else, if one is ever
wanted; it's off by default.

## Turning it on

In `.env` on the workstation, then `npm run deploy -- --env` and `npm run deploy`:

| Variable | Example | Meaning |
|---|---|---|
| `PAPERS_PUBLIC` | `catalogue` | Turns the catalogue on (default `none`) |
| `PAPERS_PUBLIC_TITLE` | `Papers` | The site's name |
| `PAPERS_PUBLIC_URL` | `https://papers.majerus.us` | The public address, given in `site.json` |
| `PAPERS_PUBLIC_HOLDINGS` | `https://holdings.majerus.us` | The public holdings site, linked from each paper |
| `PAPERS_SITE_LINKS` | `https://corpus.majerus.us,https://quotes.majerus.us` | Other public sites to link to |
| `PAPERS_PUBLIC_PORT` | `off` | An extra listener for the catalogue alone (off by default) |
| `PAPERS_EXCLUDE_TAGS` | `private` | Zotero tags that keep a paper out (the default) |

Check it on the LAN at `http://papers-mcp.localdomain:8000/`. Then, in Cloudflare Zero Trust → Networks →
Tunnels, add a public hostname (for example `papers.majerus.us`) for `http://papers-mcp.localdomain:8000`, with no
Access application. The other sites pick up the new one once it's in their own site-links setting
(`CORPUS_SITE_LINKS` and quote-mcp's `vocab/site.md`).
