#!/bin/bash
# One-time setup of the papers-mcp LXC. Runs as root (tools/deploy.mjs --provision).
# Idempotent: rerunning it changes nothing that is already in place.
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
  apt-get update -q
  apt-get install -y -q ca-certificates curl gnupg
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
  apt-get update -q
  apt-get install -y -q nodejs
fi
# better-sqlite3 13 ships no prebuilt binaries, so npm ci compiles it.
apt-get install -y -q curl build-essential python3

id papers >/dev/null 2>&1 || useradd --system --home-dir /var/lib/papers-mcp --shell /usr/sbin/nologin papers
install -d -o papers -g papers -m 0750 /var/lib/papers-mcp /var/lib/papers-mcp/files /var/lib/papers-mcp/backups
install -d -m 0755 /opt/papers-mcp /opt/papers-mcp/releases /etc/papers-mcp
if [ ! -f /etc/papers-mcp/env ]; then
  install -m 0640 -g papers /dev/null /etc/papers-mcp/env
  cat > /etc/papers-mcp/env <<'ENV'
PAPERS_DB=/var/lib/papers-mcp/papers.db
PAPERS_DATA_DB=/var/lib/papers-mcp/data.db
PAPERS_FILES=/var/lib/papers-mcp/files
PAPERS_HOST=0.0.0.0
PAPERS_PORT=8000
PAPERS_REFRESH_SECONDS=600
PAPERS_WEBDAV_URL=http://zotero-webdav.localdomain/zotero/
PAPERS_WEBDAV_USERNAME=papers
ENV
fi

echo "node=$(node --version)"
echo "provisioned=$(hostname)"
