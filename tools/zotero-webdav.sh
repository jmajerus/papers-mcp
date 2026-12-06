#!/usr/bin/env bash
# Set up (or redo) Zotero's WebDAV store on zotero-webdav.localdomain, then
# check both logins. Run from the repo root: tools/zotero-webdav.sh
#
# Needs in .env (gitignored):
#   AUTHORING_DEPLOY_PASSWORD  the LXCs' shared authoring login
#   ZOTERO_WEBDAV_PASSWORD     the zotero login (Zotero apps, zotero-mcp)
#   PAPERS_WEBDAV_PASSWORD     the papers login (papers-mcp, read-only)
# The two WebDAV passwords are generated and added to .env if missing.
set -euo pipefail
cd "$(dirname "$0")/.."

host=${ZOTERO_WEBDAV_HOST:-zotero-webdav.localdomain}
touch .env
chmod 600 .env
get() { grep -E "^$1=" .env | tail -1 | cut -d= -f2- || true; }
for name in ZOTERO_WEBDAV_PASSWORD PAPERS_WEBDAV_PASSWORD; do
  [ -n "$(get "$name")" ] || echo "$name=$(openssl rand -base64 30 | tr -d '/+=' | head -c 32)" >> .env
done
authoring=$(get AUTHORING_DEPLOY_PASSWORD)
zotero=$(get ZOTERO_WEBDAV_PASSWORD)
papers=$(get PAPERS_WEBDAV_PASSWORD)
[ -n "$authoring" ] || { echo "AUTHORING_DEPLOY_PASSWORD is missing from .env." >&2; exit 1; }

export SSHPASS=$authoring
ssh_opts=(-o StrictHostKeyChecking=accept-new -o ConnectTimeout=10)
remote=/tmp/zotero-webdav-provision
sshpass -e ssh "${ssh_opts[@]}" "authoring@$host" "rm -rf $remote && mkdir -m 700 -p $remote"
# The WebDAV passwords travel as a file only authoring can read, never on a command line or stdin shared with
# sudo (which may or may not read a password line).
secrets=$(mktemp)
trap 'rm -f "$secrets"' EXIT
printf '%s\n%s\n' "$zotero" "$papers" > "$secrets"
sshpass -e scp -q "${ssh_opts[@]}" deploy/zotero-webdav/provision.sh deploy/zotero-webdav/zotero-webdav.conf "authoring@$host:$remote/"
sshpass -e scp -q "${ssh_opts[@]}" "$secrets" "authoring@$host:$remote/passwords"
printf '%s\n' "$authoring" |
  sshpass -e ssh "${ssh_opts[@]}" "authoring@$host" "sudo -S -p '' bash -c 'bash $remote/provision.sh < $remote/passwords'; status=\$?; rm -rf $remote; exit \$status"

# Checks: health, each login's reach, and a write round trip as zotero.
base="http://$host"
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
check() { local want=$1 got=$2 what=$3; [ "$got" = "$want" ] && echo "ok    $what ($got)" || { echo "FAIL  $what: wanted $want, got $got" >&2; failed=1; }; }
failed=0
test_file="$base/zotero/zotero-provision-check.prop"
check 200 "$(code "$base/health")" "health"
check 401 "$(code -X PROPFIND -H 'Depth: 1' "$base/zotero/")" "no login is refused"
check 207 "$(code -X PROPFIND -H 'Depth: 1' -u "papers:$papers" "$base/zotero/")" "papers can list"
# Apache answers a denied write by an authenticated user with 401 (log in as someone else), not 403.
got=$(code -X PUT --data-binary x -u "papers:$papers" "$test_file"); [ "$got" = 403 ] && got=401
check 401 "$got" "papers can't write"
check 201 "$(code -X PUT --data-binary x -u "zotero:$zotero" "$test_file")" "zotero can write"
check 200 "$(code -u "papers:$papers" "$test_file")" "papers can read"
check 204 "$(code -X DELETE -u "zotero:$zotero" "$test_file")" "zotero can delete"
exit $failed
