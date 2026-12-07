#!/usr/bin/env node
// Deploys papers-mcp to its LXC (papers-mcp.localdomain), on holdings-mcp's pattern: SSH as the shared
// `authoring` login, one `sudo -S` call per step with the password piped on stdin, a release directory per
// deploy, a health check, and rollback to the previous release on failure. The index is rebuildable, so a
// rollback needs no store put back; data.db (pinned labels) only grows tables, never changes them.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const HOST = process.env.PAPERS_DEPLOY_HOST ?? "authoring@papers-mcp.localdomain";
const ASKPASS = path.join(root, "tools", "askpass.mjs");
const ENV_NAMES = ["PAPERS_WEBDAV_URL", "PAPERS_WEBDAV_USERNAME", "PAPERS_WEBDAV_PASSWORD", "PAPERS_ZOTERO_API", "PAPERS_ZOTERO_LIBRARY",
  "PAPERS_ZOTERO_API_KEY", "PAPERS_HOLDINGS_URL", "PAPERS_QUOTE_MCP_URL", "PAPERS_CORPUS_URL", "PAPERS_UPLOAD_DIR", "PAPERS_ZOTERO_MCP_URL", "PAPERS_SELF_URL", "PAPERS_REFRESH_SECONDS", "ACCESS_TEAM_DOMAIN", "PAPERS_STAGING_COLLECTION", "PAPERS_CONTACT_EMAIL",
  "PAPERS_PUBLIC", "PAPERS_PUBLIC_TITLE", "PAPERS_PUBLIC_URL", "PAPERS_PUBLIC_DB", "PAPERS_PUBLIC_PORT", "PAPERS_PUBLIC_HOLDINGS", "PAPERS_SITE_LINKS", "PAPERS_EXCLUDE_TAGS"];

const USAGE = `Usage: npm run deploy -- [--provision | --env] [--skip-tests]

  (no flag)        build, test, install this checkout as a new release, restart, health-check, roll back
                   on failure, and record the branch and commit in /var/lib/papers-mcp/deployed.json
  --provision      one-time setup of the LXC (Node 22, build tools, the papers user, directories)
  --env            copy the server's settings from .env into /etc/papers-mcp/env (mode 0640) and restart:
                   ${ENV_NAMES.join(", ")}.
                   Only those set in .env are replaced; the server's others are left as they are
  --skip-tests     deploy without running the test suite first

Needs AUTHORING_DEPLOY_PASSWORD in .env.`;

const password = process.env.AUTHORING_DEPLOY_PASSWORD;
const sshOptions = ["-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=10"];
const sshEnv = () => ({ ...process.env, SSH_ASKPASS: ASKPASS, SSH_ASKPASS_REQUIRE: "force", DISPLAY: process.env.DISPLAY || "papers-deploy" });
const shellQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

/** Runs a bash script as root on the host; resolves with its stdout (also echoed). */
function runAsRoot(script) {
  const encoded = Buffer.from(script).toString("base64");
  const command = `sudo -S -p '' bash -c "$(printf %s '${encoded}' | base64 -d)"`;
  return new Promise((resolve, reject) => {
    const ssh = spawn("ssh", [...sshOptions, HOST, command], { env: sshEnv(), stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    ssh.stdout.on("data", (chunk) => {
      out += chunk;
      process.stdout.write(chunk);
    });
    ssh.stdin.end(`${password}\n`);
    ssh.on("error", reject);
    ssh.on("exit", (code) => (code === 0 ? resolve(out) : reject(new Error(`${HOST}: remote script exited with ${code}`))));
  });
}

const HEALTH = `
for i in $(seq 1 30); do
  if curl -sf "http://127.0.0.1:$PAPERS_PORT/health"; then echo; exit_ok=1; break; fi
  sleep 1
done
[ -n "\${exit_ok:-}" ] || { journalctl -u papers-mcp.service -n 20 --no-pager || true; echo "papers-mcp didn't answer /health within 30 seconds." >&2; false; }`;

async function provision() {
  await runAsRoot(fs.readFileSync(path.join(root, "deploy", "provision.sh"), "utf8"));
  console.log("\nProvisioned. Next: npm run deploy -- --env, then npm run deploy");
}

/** Sets the server's settings from this machine's .env, so secrets never pass through a chat or a command line. */
async function pushEnv() {
  const names = ENV_NAMES.filter((n) => process.env[n]?.trim());
  if (!names.length) throw new Error(`None of ${ENV_NAMES.join(", ")} is set in .env.`);
  console.log(`Setting ${names.join(", ")} on the server; leaving ${ENV_NAMES.filter((n) => !names.includes(n)).join(", ") || "nothing else"} as it is.`);
  // The file is sourced by bash (deploys, the CLI wrapper) and read by systemd: single quotes keep a value literal for
  // both, and a value that could break out of them is refused rather than escaped.
  const unsafe = names.find((n) => /['\\\n\r]/.test(process.env[n].trim()));
  if (unsafe) throw new Error(`${unsafe} contains a quote, backslash, or line break, which /etc/papers-mcp/env can't hold safely.`);
  const encoded = Buffer.from(`${names.map((n) => `${n}='${process.env[n].trim()}'`).join("\n")}\n`).toString("base64");
  await runAsRoot(`
set -euo pipefail
f=/etc/papers-mcp/env
grep -v ${names.map((n) => `-e '^${n}='`).join(" ")} "$f" > "$f.new" || true
printf %s ${shellQuote(encoded)} | base64 -d >> "$f.new"
chown root:papers "$f.new" && chmod 0640 "$f.new" && mv "$f.new" "$f"
cut -d= -f1 "$f" | tr '\\n' ' '; echo
systemctl is-active --quiet papers-mcp.service || exit 0
systemctl restart papers-mcp.service
set -a; . "$f"; set +a
${HEALTH}`);
}

function git(args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

async function deploy({ skipTests }) {
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
  const local = Object.entries(lock.packages ?? {}).find(([name, p]) => name.startsWith("node_modules/") && p.link);
  if (local) throw new Error(`${local[0].slice("node_modules/".length)} is installed from a local folder, which the server can't reach: install its release tarball first.`);
  execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
  if (!skipTests) execFileSync("npm", ["test"], { cwd: root, stdio: "inherit" });

  const id = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
  const tarball = path.join(os.tmpdir(), `papers-mcp-${id}.tgz`);
  execFileSync("tar", ["czf", tarball, "-C", root, "dist", "deploy", "package.json", "package-lock.json"]);
  execFileSync("scp", [...sshOptions, tarball, `${HOST}:/tmp/`], { env: sshEnv(), stdio: "inherit" });
  fs.rmSync(tarball);

  await runAsRoot(`
set -euo pipefail
release=/opt/papers-mcp/releases/${id}
mkdir -p "$release"
tar xzf /tmp/papers-mcp-${id}.tgz -C "$release"
rm -f /tmp/papers-mcp-${id}.tgz
cd "$release"
npm ci --omit=dev --no-audit --no-fund --loglevel=error
set -a; . /etc/papers-mcp/env; set +a
previous=$(readlink /opt/papers-mcp/current || true)
echo "previous=$previous"
install_units() {
  install -m 0644 "$1/deploy/papers-mcp.service" "$1/deploy/papers-backup.service" "$1/deploy/papers-backup.timer" /etc/systemd/system/ \\
    && install -m 0755 "$1/deploy/papers-mcp" /usr/local/bin/papers-mcp \\
    && systemctl daemon-reload
}
rollback() {
  status=$?
  [ "$status" -eq 0 ] && return
  journalctl -u papers-mcp.service -n 20 --no-pager || true
  if [ -n "$previous" ]; then
    ln -sfn "$previous" /opt/papers-mcp/current
    install_units "$previous" && systemctl restart papers-mcp.service && echo "rolled_back=$previous" || echo "rollback_incomplete=$previous"
  fi
  exit "$status"
}
trap rollback EXIT
ln -sfn "$release" /opt/papers-mcp/current.new && mv -T /opt/papers-mcp/current.new /opt/papers-mcp/current
install_units "$release"
systemctl enable --quiet papers-mcp.service papers-backup.timer
systemctl start papers-backup.timer
systemctl restart papers-mcp.service
${HEALTH}
echo "installed=${id}"
trap - EXIT
ls -1dt /opt/papers-mcp/releases/* | tail -n +4 | xargs -r rm -rf
`);
  const record = { branch: git(["rev-parse", "--abbrev-ref", "HEAD"]), commit: git(["rev-parse", "HEAD"]), local: true, dirty: git(["status", "--porcelain"]) !== "", at: new Date().toISOString() };
  const encoded = Buffer.from(JSON.stringify(record)).toString("base64");
  const file = "/var/lib/papers-mcp/deployed.json";
  await runAsRoot(`printf %s ${shellQuote(encoded)} | base64 -d > ${file}.new && chmod 0644 ${file}.new && mv ${file}.new ${file} && echo`);
}

async function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) return console.log(USAGE);
  const known = new Set(["--provision", "--env", "--skip-tests"]);
  const unknown = argv.find((a) => !known.has(a));
  if (unknown) throw new Error(`Unknown argument ${unknown}.\n\n${USAGE}`);
  if (!password) throw new Error(`AUTHORING_DEPLOY_PASSWORD is not set.\n\n${USAGE}`);
  if (argv.includes("--provision")) return provision();
  if (argv.includes("--env")) return pushEnv();
  return deploy({ skipTests: argv.includes("--skip-tests") });
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
