import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "./config.js";
import Database from "better-sqlite3";
import { openData, openIndex } from "./db.js";
import { dryRunText, labelDryRun } from "./label-dry-run.js";
import { type Stores, papersStatus } from "./papers.js";
import { stopPdfWorkers } from "./pdf.js";
import { publishSnapshot } from "./public/snapshot.js";
import { refresh, startRefresh } from "./refresh.js";
import { serveHttp, servePublic, serveStdio } from "./server.js";

/**
 *   papers-mcp index               sync the paper items from Zotero and index the PDFs that changed;
 *                                  exits 1 when the sync or any file failed
 *   papers-mcp reindex             the same, after forgetting every file (to re-extract them all)
 *   papers-mcp serve               MCP over HTTP (PAPERS_HOST, PAPERS_PORT), refreshing every PAPERS_REFRESH_SECONDS
 *   papers-mcp status              what the status tool answers
 *   papers-mcp publish             rebuild the public catalogue's snapshot now (PAPERS_PUBLIC=catalogue)
 *   papers-mcp backup [--dir data/backups] [--keep 14]
 *                                  copies data.db, the one store that can't be rebuilt
 *   papers-mcp labels-dry-run [--json]
 *                                  what deciding every PDF's page labels again by this build's rules would change,
 *                                  with the quotes on each; opens both stores read-only and changes nothing
 *   papers-mcp stdio               MCP over stdio, for local clients
 */

const argv = process.argv.slice(3);
const option = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const say = (text: string) => process.stderr.write(text);

function stores(): Stores {
  const config = loadConfig();
  return { db: openIndex(config.dbPath), data: openData(config.dataDbPath), config };
}

async function indexCommand(again: boolean) {
  const s = stores();
  if (again) s.db.prepare("UPDATE files SET extractor_version = -1").run();
  const r = await refresh(s, say, "cli");
  stopPdfWorkers();
  for (const e of r.index?.errors ?? []) console.log(`Error: ${e}`);
  if (r.error || r.index?.failed) process.exitCode = 1;
}

async function serveCommand() {
  const s = stores();
  const refresher = startRefresh(s, s.config.refreshSeconds, say);
  await serveHttp(s, { host: s.config.host, port: s.config.port, refreshNow: refresher.now });
  if (s.config.public.level === "catalogue" && s.config.public.port) await servePublic(s, s.config.host, s.config.public.port);
}

async function publishCommand() {
  const s = stores();
  if (s.config.public.level !== "catalogue") throw new Error("There's nothing to publish with PAPERS_PUBLIC=none; set it to catalogue.");
  const r = await publishSnapshot(s, s.config.public, say);
  console.log(r.changed ? `Wrote ${s.config.public.file}: ${r.papers} papers.` : `Unchanged: ${r.papers} papers.`);
}

async function backupCommand() {
  const dir = option("--dir") ?? "data/backups";
  const keep = Number(option("--keep") ?? 14);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `data-${new Date().toISOString().slice(0, 10)}.db`);
  await stores().data.backup(file);
  const old = readdirSync(dir).filter((f) => /^data-\d{4}-\d\d-\d\d\.db$/.test(f)).sort().slice(0, -keep);
  for (const f of old) rmSync(join(dir, f));
  console.log(`Backed up data.db to ${file}${old.length ? `; removed ${old.length} older` : ""}.`);
}

function labelsDryRunCommand() {
  const config = loadConfig();
  // Read-only, and not through openIndex/openData, which would bring an older store's schema up to this build's.
  const index = new Database(config.dbPath, { readonly: true, fileMustExist: true });
  const data = new Database(config.dataDbPath, { readonly: true, fileMustExist: true });
  const report = labelDryRun(index, data, config.filesDir);
  console.log(argv.includes("--json") ? JSON.stringify(report, null, 2) : dryRunText(report));
}

const commands: Record<string, () => unknown> = {
  index: () => indexCommand(false),
  reindex: () => indexCommand(true),
  serve: serveCommand,
  status: () => console.log(JSON.stringify(papersStatus(stores()), null, 2)),
  publish: publishCommand,
  backup: backupCommand,
  "labels-dry-run": labelsDryRunCommand,
  stdio: () => serveStdio(stores()),
};

const command = process.argv[2];
if (!command || !commands[command]) {
  console.error(`Usage: papers-mcp <${Object.keys(commands).join(" | ")}>`);
  process.exitCode = 2;
} else {
  Promise.resolve(commands[command]()).catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
