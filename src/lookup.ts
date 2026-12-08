/**
 * Looking a paper up by an identifier or a pasted reference (PLAN.md, Intake: by identifier): Crossref for a DOI,
 * with OpenAlex as the fallback; arXiv's API for an arXiv id; PubMed's E-utilities for a PMID; Crossref's
 * bibliographic search for a reference. OpenAlex says whether a free copy exists, with Unpaywall too when
 * PAPERS_CONTACT_EMAIL is set (Unpaywall requires one). Nothing here writes anywhere.
 */

export type Identifier =
  | { kind: "doi"; doi: string }
  | { kind: "arxiv"; arxiv: string }
  | { kind: "pmid"; pmid: string }
  | { kind: "reference"; text: string };

export interface LookupConfig {
  /** Sent as Crossref's and OpenAlex's mailto and as Unpaywall's email, only when set. */
  contactEmail?: string;
  timeoutMs?: number;
}

/** A paper's metadata, whichever service it came from. */
export interface Metadata {
  doi: string | null;
  arxiv: string | null;
  pmid: string | null;
  title: string;
  authors: string[];
  /** Those of the authors that are groups (an organization, a consortium), when the service says so (PubMed does). */
  groups?: string[];
  year: number | null;
  venue: string | null;
  /** The Zotero item type it would be filed as. */
  item_type: string;
  source: "Crossref" | "OpenAlex" | "arXiv" | "PubMed";
  /** Crossref's relevance score, for a reference search. */
  score?: number;
}

export interface OpenAccess {
  available: boolean;
  pdf_url: string | null;
  landing_url: string | null;
  /** gold, green, hybrid, bronze, diamond, or closed (OpenAlex's oa_status). */
  status: string | null;
  license: string | null;
  /** publishedVersion, acceptedVersion, or submittedVersion. */
  version: string | null;
  source: string;
}

/** A DOI as Crossref writes it, from a bare DOI, a doi.org link, or "doi:"; null if there is none. */
export function normalizeDoi(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let s = raw.trim();
  try {
    s = decodeURIComponent(s);
  } catch { /* Not URL-encoded. */ }
  const m = s.match(/\b(10\.\d{4,9}\/\S+)/);
  if (!m) return null;
  return m[1].replace(/[.,;:'"\])}>]+$/, "");
}

const ARXIV_NEW = /^(\d{4}\.\d{4,5})(v\d+)?$/;
const ARXIV_OLD = /^([a-z-]+(?:\.[A-Z]{2})?\/\d{7})(v\d+)?$/;

/** An arXiv id without its version, from an id, "arXiv:<id>", an arxiv.org link, or arXiv's DOI; null if none. */
export function normalizeArxiv(raw: string): string | null {
  const s = raw.trim();
  const link = s.match(/arxiv\.org\/(?:abs|pdf)\/(.+?)(?:\.pdf)?(?:[?#].*)?$/i)?.[1];
  const doi = s.match(/10\.48550\/arxiv\.(.+)$/i)?.[1];
  const id = (link ?? doi ?? s.replace(/^arxiv:\s*/i, "")).trim();
  const m = id.match(ARXIV_NEW) ?? id.match(ARXIV_OLD);
  return m ? m[1] : null;
}

/** What kind of input this is. Anything that isn't an identifier is a reference to search for. */
export function parseIdentifier(input: string): Identifier {
  const s = input.trim();
  const arxiv = normalizeArxiv(s);
  if (arxiv && (/arxiv/i.test(s) || ARXIV_NEW.test(s) || ARXIV_OLD.test(s))) return { kind: "arxiv", arxiv };
  const pmid = s.match(/^(?:pmid:?\s*)?(\d{1,9})$/i)?.[1] ?? s.match(/pubmed\.ncbi\.nlm\.nih\.gov\/(\d{1,9})/i)?.[1];
  if (pmid) return { kind: "pmid", pmid };
  // A DOI is the whole input (or a link to it), not one mentioned in a pasted reference.
  if (/^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)?10\.\d{4,9}\/\S+$/i.test(s)) {
    const doi = normalizeDoi(s);
    if (doi) return { kind: "doi", doi };
  }
  return { kind: "reference", text: s.replace(/\s+/g, " ") };
}

const CROSSREF_TYPES: Record<string, string> = {
  "journal-article": "journalArticle", "proceedings-article": "conferencePaper", report: "report", "report-component": "report",
  "posted-content": "preprint", dissertation: "thesis", "book-chapter": "bookSection", "book-section": "bookSection",
  "book-part": "bookSection", book: "book", monograph: "book", "edited-book": "book", "reference-entry": "encyclopediaArticle",
};
const OPENALEX_TYPES: Record<string, string> = {
  article: "journalArticle", preprint: "preprint", report: "report", dissertation: "thesis", "book-chapter": "bookSection", book: "book",
};

export class LookupError extends Error {}

async function getJson(url: URL, config: LookupConfig, what: string): Promise<unknown | null> {
  const text = await getText(url, config, what);
  return text === null ? null : JSON.parse(text);
}

/** GET with a timeout and one retry on 429/5xx; null for a 404. */
async function getText(url: URL, config: LookupConfig, what: string): Promise<string | null> {
  for (let attempt = 1; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, { headers: { "user-agent": "paper-lookup/1.0", accept: "application/json, application/atom+xml" }, signal: AbortSignal.timeout(config.timeoutMs ?? 20_000) });
    } catch (error) {
      if (attempt < 2) continue;
      throw new LookupError(`${what} did not answer: ${(error as Error).message}`);
    }
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 2) {
      await res.body?.cancel();
      await new Promise((r) => setTimeout(r, 1500));
      continue;
    }
    if (!res.ok) throw new LookupError(`${what} answered ${res.status}.`);
    return res.text();
  }
}

const withMailto = (url: URL, config: LookupConfig) => {
  if (config.contactEmail) url.searchParams.set("mailto", config.contactEmail);
  return url;
};

interface CrossrefWork {
  DOI: string; title?: string[]; author?: { given?: string; family?: string; name?: string }[]; editor?: unknown[];
  issued?: { "date-parts"?: (number | null)[][] }; "container-title"?: string[]; publisher?: string; type?: string; score?: number;
}

function fromCrossref(w: CrossrefWork): Metadata {
  return {
    doi: w.DOI, arxiv: null, pmid: null, title: (w.title?.[0] ?? "").replace(/\s+/g, " ").trim(),
    authors: (w.author ?? []).map((a) => a.name ?? [a.family, a.given].filter(Boolean).join(", ")),
    year: w.issued?.["date-parts"]?.[0]?.[0] ?? null, venue: w["container-title"]?.[0] ?? (w.type === "report" ? w.publisher ?? null : null),
    item_type: CROSSREF_TYPES[w.type ?? ""] ?? "journalArticle", source: "Crossref", ...(w.score !== undefined ? { score: Math.round(w.score * 10) / 10 } : {}),
  };
}

interface OpenAlexWork {
  doi?: string | null; title?: string | null; publication_year?: number | null; type?: string;
  authorships?: { author?: { display_name?: string } }[]; primary_location?: { source?: { display_name?: string } | null } | null;
  ids?: { pmid?: string }; open_access?: { is_oa?: boolean; oa_status?: string; oa_url?: string | null };
  best_oa_location?: { pdf_url?: string | null; landing_page_url?: string | null; license?: string | null; version?: string | null } | null;
}

const OPENALEX_SELECT = "doi,title,publication_year,type,authorships,primary_location,ids,open_access,best_oa_location";

function fromOpenAlex(w: OpenAlexWork): Metadata {
  return {
    doi: normalizeDoi(w.doi), arxiv: null, pmid: w.ids?.pmid?.match(/(\d+)$/)?.[1] ?? null, title: (w.title ?? "").trim(),
    authors: (w.authorships ?? []).map((a) => a.author?.display_name ?? "").filter(Boolean), year: w.publication_year ?? null,
    venue: w.primary_location?.source?.display_name ?? null, item_type: OPENALEX_TYPES[w.type ?? ""] ?? "journalArticle", source: "OpenAlex",
  };
}

function oaFromOpenAlex(w: OpenAlexWork): OpenAccess {
  const best = w.best_oa_location ?? null;
  return {
    available: Boolean(w.open_access?.is_oa), pdf_url: best?.pdf_url ?? null, landing_url: best?.landing_page_url ?? w.open_access?.oa_url ?? null,
    status: w.open_access?.oa_status ?? null, license: best?.license ?? null, version: best?.version ?? null, source: "OpenAlex",
  };
}

async function openAlexWork(doi: string, config: LookupConfig): Promise<OpenAlexWork | null> {
  const url = withMailto(new URL(`https://api.openalex.org/works/doi:${encodeURIComponent(doi)}`), config);
  url.searchParams.set("select", OPENALEX_SELECT);
  return (await getJson(url, config, "OpenAlex")) as OpenAlexWork | null;
}

/** A DOI's metadata: Crossref, else OpenAlex (which also knows DataCite DOIs). Null when neither has it. */
export async function lookupDoi(doi: string, config: LookupConfig): Promise<Metadata | null> {
  const body = (await getJson(withMailto(new URL(`https://api.crossref.org/works/${encodeURIComponent(doi)}`), config), config, "Crossref")) as { message?: CrossrefWork } | null;
  if (body?.message) return fromCrossref(body.message);
  const w = await openAlexWork(doi, config);
  return w ? fromOpenAlex(w) : null;
}

/** Whether a DOI has a free copy: Unpaywall when an email is configured, else OpenAlex (built on Unpaywall's data). */
export async function openAccessForDoi(doi: string, config: LookupConfig): Promise<OpenAccess | null> {
  if (config.contactEmail) {
    const url = new URL(`https://api.unpaywall.org/v2/${encodeURIComponent(doi)}`);
    url.searchParams.set("email", config.contactEmail);
    const u = (await getJson(url, config, "Unpaywall")) as {
      is_oa?: boolean; oa_status?: string; best_oa_location?: { url_for_pdf?: string | null; url_for_landing_page?: string | null; url?: string | null; license?: string | null; version?: string | null } | null;
    } | null;
    if (u) {
      const best = u.best_oa_location ?? null;
      return {
        available: Boolean(u.is_oa), pdf_url: best?.url_for_pdf ?? null, landing_url: best?.url_for_landing_page ?? best?.url ?? null,
        status: u.oa_status ?? null, license: best?.license ?? null, version: best?.version ?? null, source: "Unpaywall",
      };
    }
  }
  const w = await openAlexWork(doi, config);
  return w ? oaFromOpenAlex(w) : null;
}

/** Open access for many DOIs at once, 50 per OpenAlex request. A DOI OpenAlex doesn't know is left out. */
export async function openAccessForDois(dois: string[], config: LookupConfig): Promise<Map<string, OpenAccess>> {
  const out = new Map<string, OpenAccess>();
  for (let i = 0; i < dois.length; i += 50) {
    const batch = dois.slice(i, i + 50);
    const url = withMailto(new URL("https://api.openalex.org/works"), config);
    url.searchParams.set("filter", `doi:${batch.map((d) => d.replace(/\|/g, "")).join("|")}`);
    url.searchParams.set("per-page", "50");
    url.searchParams.set("select", "doi,open_access,best_oa_location");
    const body = (await getJson(url, config, "OpenAlex")) as { results?: OpenAlexWork[] } | null;
    for (const w of body?.results ?? []) {
      const doi = normalizeDoi(w.doi);
      if (doi) out.set(doi.toLowerCase(), oaFromOpenAlex(w));
    }
  }
  return out;
}

const xmlText = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

/** An arXiv preprint's metadata, with the journal DOI when the paper was since published. */
export async function lookupArxiv(id: string, config: LookupConfig): Promise<{ metadata: Metadata; journal_doi: string | null } | null> {
  const url = new URL("https://export.arxiv.org/api/query");
  url.searchParams.set("id_list", id);
  const xml = await getText(url, config, "arXiv");
  const entry = xml?.match(/<entry>([\s\S]*?)<\/entry>/)?.[1];
  if (!entry || /<title>Error<\/title>/i.test(entry) || !/<id>/.test(entry)) return null;
  const tag = (name: string) => entry.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`))?.[1];
  const journalDoi = normalizeDoi(tag("arxiv:doi"));
  return {
    metadata: {
      doi: null, arxiv: id, pmid: null, title: xmlText(tag("title") ?? ""), authors: [...entry.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>/g)].map((m) => xmlText(m[1])),
      year: Number(tag("published")?.slice(0, 4)) || null, venue: "arXiv", item_type: "preprint", source: "arXiv",
    },
    journal_doi: journalDoi,
  };
}

/** A PubMed record's metadata, with its DOI when PubMed has one. */
export async function lookupPmid(pmid: string, config: LookupConfig): Promise<Metadata | null> {
  const url = new URL("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi");
  url.searchParams.set("db", "pubmed");
  url.searchParams.set("id", pmid);
  url.searchParams.set("retmode", "json");
  const body = (await getJson(url, config, "PubMed")) as { result?: Record<string, {
    title?: string; authors?: { name: string; authtype?: string }[]; pubdate?: string; fulljournalname?: string; source?: string; articleids?: { idtype: string; value: string }[]; error?: string;
  }> } | null;
  const r = body?.result?.[pmid];
  if (!r || r.error || !r.title) return null;
  return {
    doi: normalizeDoi(r.articleids?.find((a) => a.idtype === "doi")?.value), arxiv: null, pmid, title: r.title.replace(/\.$/, ""),
    authors: (r.authors ?? []).map((a) => a.name), groups: (r.authors ?? []).filter((a) => a.authtype === "CollectiveName").map((a) => a.name),
    year: Number(r.pubdate?.match(/\d{4}/)?.[0]) || null, venue: r.fulljournalname ?? r.source ?? null,
    item_type: "journalArticle", source: "PubMed",
  };
}

/** Crossref's best matches for a pasted reference, best first; a person confirms which (if any) it is. */
export async function searchReference(text: string, config: LookupConfig, rows = 5): Promise<Metadata[]> {
  const url = withMailto(new URL("https://api.crossref.org/works"), config);
  url.searchParams.set("query.bibliographic", text.slice(0, 1000));
  url.searchParams.set("rows", String(rows));
  url.searchParams.set("select", "DOI,title,author,issued,container-title,publisher,type,score");
  const body = (await getJson(url, config, "Crossref")) as { message?: { items?: CrossrefWork[] } } | null;
  return (body?.message?.items ?? []).map(fromCrossref);
}
