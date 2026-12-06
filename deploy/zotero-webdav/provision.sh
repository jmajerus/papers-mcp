#!/bin/bash
# Set up Zotero's WebDAV file store on zotero-webdav.localdomain. Runs as root
# (tools/zotero-webdav.sh sends it over SSH as authoring, through sudo).
# Reads two lines on stdin (a file the wrapper copies over): the zotero login's password, then the papers
# login's. Idempotent: rerunning it reinstalls the site and resets both
# passwords, and never touches the files.
set -euo pipefail

IFS= read -r zotero_password
IFS= read -r papers_password
[ -n "$zotero_password" ] && [ -n "$papers_password" ] || { echo "Both passwords are required." >&2; exit 1; }

export DEBIAN_FRONTEND=noninteractive
if ! command -v apache2 >/dev/null || ! command -v htpasswd >/dev/null; then
  apt-get update -q
  apt-get install -y -q apache2 apache2-utils
fi

install -d -o www-data -g www-data -m 0750 /srv/zotero-webdav /srv/zotero-webdav/zotero
echo ok > /srv/zotero-webdav-health.txt

install -d -m 0750 -g www-data /etc/zotero-webdav
umask 027
printf %s "$zotero_password" | htpasswd -ciB /etc/zotero-webdav/htpasswd.new zotero >/dev/null 2>&1
printf %s "$papers_password" | htpasswd -iB /etc/zotero-webdav/htpasswd.new papers >/dev/null 2>&1
chgrp www-data /etc/zotero-webdav/htpasswd.new
mv /etc/zotero-webdav/htpasswd.new /etc/zotero-webdav/htpasswd
umask 022

install -m 0644 "$(dirname "$0")/zotero-webdav.conf" /etc/apache2/sites-available/zotero-webdav.conf
a2enmod -q dav dav_fs auth_basic authn_file authz_user >/dev/null
a2dissite -q 000-default >/dev/null 2>&1 || true
a2ensite -q zotero-webdav >/dev/null
apache2ctl configtest
systemctl enable -q apache2
systemctl reload apache2 2>/dev/null || systemctl restart apache2

echo "files=$(find /srv/zotero-webdav/zotero -maxdepth 1 -name '*.zip' | wc -l)"
echo "disk=$(df -h --output=avail /srv/zotero-webdav | tail -1 | tr -d ' ') free"
echo "provisioned=$(hostname)"
