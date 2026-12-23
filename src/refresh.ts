import { reanchorAnchors } from "./anchors.js";
import { reconcileCalibre, syncCandidates } from "./calibre.js";
import { scanUploads } from "./uploads.js";
import { now, setMeta } from "./db.js";
import { publishSnapshot } from "./public/snapshot.js";
import { type IndexResult, indexPapers } from "./indexer.js";
import type { Stores } from "./papers.js";
import { tellQuotes } from "./quoteMcp.js";
import { type SyncResult, syncCollections, syncZotero } from "./zotero.js";

/**
 * One refresh: sync from Zotero, then index what changed. Errors are recorded for status, not thrown. Each run is
 * kept in refresh_runs for the admin's sync log; trigger says what started it (timer, button, filing, api, cli).
 */
export async function refresh(s: Stores, log: (text: string) => void = () => {}, trigger = "timer"): Promise<{ sync?: SyncResult; index?: IndexResult; error?: string }> {
  const started = Date.now();
  const lines: string[] = [];
  const stages: string[] = [];
  const out = await refreshSteps(s, (text) => { lines.push(text.trimEnd()); log(text); }, stages);
  // The run's errors, every stage's: the sync (out.error), the index's own (a PDF it couldn't read, no WebDAV),
  // then collections, upload-paper, Calibre, and the catalogue.
  const errors = [...new Set([out.error, ...(out.index?.errors ?? []), ...stages].filter(Boolean))].join("; ") || null;
  try {
    s.db.prepare(`INSERT INTO refresh_runs (trigger, started_at, finished_at, ms, fetched, removed, indexed, failed, error, log)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(trigger, new Date(started).toISOString(), now(), Date.now() - started, out.sync?.fetched ?? null,
      out.sync?.removed ?? null, out.index?.indexed ?? null, out.index?.failed ?? null, errors, lines.join("\n").slice(0, 20_000));
    s.db.prepare("DELETE FROM refresh_runs WHERE id <= (SELECT MAX(id) - 500 FROM refresh_runs)").run();
  } catch { /* The log is a convenience: a refresh never fails for it. */ }
  return out;
}

/** The steps of a refresh. out.error is the sync's and the index's; the later stages' problems go in stages. */
async function refreshSteps(s: Stores, log: (text: string) => void, stages: string[]): Promise<{ sync?: SyncResult; index?: IndexResult; error?: string }> {
  const out: { sync?: SyncResult; index?: IndexResult; error?: string } = {};
  try {
    out.sync = await syncZotero(s.db, s.config.zotero);
    log(`Zotero: ${out.sync.full ? "full" : "incremental"} sync, ${out.sync.fetched} fetched, ${out.sync.removed} removed, version ${out.sync.version}.\n`);
    // Only the collection pages need them, so a failure here doesn't stop the refresh; it's the run's error all the same.
    await syncCollections(s.db, s.config.zotero).catch((error: Error) => {
      log(`Zotero collections not fetched: ${error.message}\n`);
      stages.push(`Zotero collections: ${error.message}`);
    });
  } catch (error) {
    // Index what the last sync knew: the files may still have changed.
    out.error = (error as Error).message;
    log(`Zotero sync failed: ${out.error}\n`);
  }
  try {
    out.index = await indexPapers(s.db, s.data, s.config, log);
    setMeta(s.db, "index_at", now());
    setMeta(s.db, "index_error", out.index.errors.length ? out.index.errors.join("\n") : null);
    log(`Index: ${out.index.indexed} indexed, ${out.index.missing} not on WebDAV, ${out.index.failed} failed, ${out.index.removed} removed.\n`);
    // quote-mcp's anchors follow the files: found again where a file changed, orphaned where its words are gone.
    const moved = reanchorAnchors(s.db, s.data);
    if (moved.reanchored + moved.orphaned + moved.found) log(`Anchors: ${moved.reanchored} moved, ${moved.found} found again, ${moved.orphaned} orphaned.\n`);
    tellQuotes(s);
  } catch (error) {
    setMeta(s.db, "index_error", (error as Error).message);
    out.error = [out.error, (error as Error).message].filter(Boolean).join("; ");
  }
  // The upload-paper folder: new PDFs read for their DOI or arXiv id.
  try {
    const up = await scanUploads(s, log);
    setMeta(s.db, "uploads_error", up.error ?? null);
    if (up.error) { log(`upload-paper not scanned: ${up.error}\n`); stages.push(`upload-paper: ${up.error}`); }
  } catch (error) {
    setMeta(s.db, "uploads_error", (error as Error).message);
    log(`upload-paper failed: ${(error as Error).message}\n`);
    stages.push(`upload-paper: ${(error as Error).message}`);
  }
  // The Calibre migration: corpus-mcp's candidates, then which of them are now filed and indexed here.
  try {
    const problem = await syncCandidates(s);
    setMeta(s.db, "calibre_error", problem);
    if (problem) { log(`Calibre candidates not copied: ${problem}\n`); stages.push(`Calibre: ${problem}`); }
    const marked = reconcileCalibre(s);
    if (marked) log(`Calibre: ${marked} filed.\n`);
  } catch (error) {
    setMeta(s.db, "calibre_error", (error as Error).message);
    log(`Calibre candidates failed: ${(error as Error).message}\n`);
    stages.push(`Calibre: ${(error as Error).message}`);
  }
  if (s.config.public.level === "catalogue") {
    try {
      const snap = await publishSnapshot(s, s.config.public, log);
      if (snap.changed) log(`Public catalogue: ${snap.papers} papers.\n`);
      setMeta(s.db, "public_error", null);
    } catch (error) {
      setMeta(s.db, "public_error", `${now()} ${(error as Error).message}`);
      log(`Public catalogue not rebuilt: ${(error as Error).message}\n`);
      stages.push(`public catalogue: ${(error as Error).message}`);
    }
  }
  return out;
}

/**
 * Asks holdings-mcp to refresh its Zotero mirror now, when that's the API in use (a base ending in /zotero), so a
 * sync right after a change in Zotero sees it. Returns why it couldn't, or null; with any other API, null.
 */
export async function refreshMirror(apiBase: string): Promise<string | null> {
  const base = apiBase.replace(/\/+$/, "");
  if (!/\/zotero$/.test(base)) return null;
  const url = `${base.replace(/\/zotero$/, "")}/api/refresh`;
  try {
    const res = await fetch(url, { method: "POST", signal: AbortSignal.timeout(90_000) });
    await res.body?.cancel();
    return res.ok ? null : `holdings-mcp answered ${res.status} to ${url}`;
  } catch (error) {
    return `holdings-mcp didn't answer ${url}: ${(error as Error).message}`;
  }
}

/**
 * Refreshes now and every `seconds` (0: only now), never two at once. A request while a run is under way (the sync
 * button, a filing) gets one more run after it, under its own trigger, so what it asked to see is synced; requests
 * meanwhile share that run. A timer tick during a run is dropped: the run under way serves it.
 */
export function startRefresh(s: Stores, seconds: number, log: (text: string) => void): { now: (trigger?: string) => Promise<void>; stop: () => void } {
  let running: Promise<void> | null = null;
  let next: { trigger: string; done: Promise<void> } | null = null;
  const start = (trigger: string): Promise<void> => (running = refresh(s, log, trigger).then(() => undefined).finally(() => { running = null; }));
  const run = (trigger = "timer"): Promise<void> => {
    if (!running) return start(trigger);
    if (trigger === "timer") return running;
    if (next) return next.done;
    const queued: { trigger: string; done: Promise<void> } = { trigger, done: running.catch(() => undefined).then(() => { next = null; return running ?? start(queued.trigger); }) };
    next = queued;
    return queued.done;
  };
  void run();
  const timer = seconds > 0 ? setInterval(() => void run(), seconds * 1000) : null;
  timer?.unref();
  return { now: run, stop: () => { if (timer) clearInterval(timer); } };
}
