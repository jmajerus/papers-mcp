# Zotero's WebDAV file store

Zotero's attachment files live on a WebDAV server on the LAN,
`zotero-webdav.localdomain`, instead of zotero.org storage (PLAN.md, *Zotero
file storage*). Zotero's records still sync through zotero.org; only the
files move.

| Who | Address | Login | Access |
|---|---|---|---|
| Zotero desktop on the LAN | `http://zotero-webdav.localdomain` | `zotero` | read and write |
| Zotero away from home, iOS and Android apps | `https://zotero-webdav.majerus.us` | `zotero` | read and write |
| zotero-mcp | `http://zotero-webdav.localdomain/zotero/` | `zotero` | read and write |
| papers-mcp | `http://zotero-webdav.localdomain/zotero/` | `papers` | read only |

Zotero adds `zotero/` to the address it is given, so the apps get the bare
host. zotero-mcp and papers-mcp are given the folder itself. The passwords
are `ZOTERO_WEBDAV_PASSWORD` and `PAPERS_WEBDAV_PASSWORD` in this repo's
`.env`, which `tools/zotero-webdav.sh` fills in the first time it runs.

## 1. The LXCs

Create them on any node, like the other service LXCs. papers-mcp's can wait
until stage 1 is ready to deploy.

| Setting | zotero-webdav | papers-mcp |
|---|---|---|
| Hostname | `zotero-webdav` | `papers-mcp` |
| Template | Debian 13 standard, as the other service LXCs (`pveam list local`; e.g. `debian-13-standard_13.1-2_amd64.tar.zst`) | same |
| Unprivileged | yes | yes |
| Features | `nesting=1` | `nesting=1` |
| Cores | 1 | 2 |
| Memory / swap | 512 MB / 512 MB | 2048 MB / 512 MB |
| Root disk | `local-lvm`, 32 GB (holds every attachment; grow it as papers are added) | `local-lvm`, 16 GB |
| Network | `eth0` on `vmbr0`, DHCP | same |
| Start at boot | yes | yes |
| Protection | on (it holds the only server copy of the files) | optional |
| Backups | in the PBS job | in the PBS job |

As a command, with your template's name and a free CT id:

```bash
pct create <id> local:vztmpl/debian-13-standard_<version>_amd64.tar.zst \
  --hostname zotero-webdav --unprivileged 1 --features nesting=1 \
  --cores 1 --memory 512 --swap 512 --rootfs local-lvm:32 \
  --net0 name=eth0,bridge=vmbr0,ip=dhcp --onboot 1 --protection 1 --start 1

pct create <id> local:vztmpl/debian-13-standard_<version>_amd64.tar.zst \
  --hostname papers-mcp --unprivileged 1 --features nesting=1 \
  --cores 2 --memory 2048 --swap 512 --rootfs local-lvm:16 \
  --net0 name=eth0,bridge=vmbr0,ip=dhcp --onboot 1 --start 1
```

Then, in each one's console, add the shared login as on the other LXCs:

```bash
apt-get update && apt-get install -y sudo
adduser authoring            # the shared authoring password
usermod -aG sudo authoring
```

## 2. The server

From this repo, once `zotero-webdav.localdomain` answers SSH:

```bash
tools/zotero-webdav.sh
```

It installs Apache with `mod_dav`, the site in
[deploy/zotero-webdav/](../deploy/zotero-webdav/), and the two logins, then
checks that a request without a login is refused, `papers` can list and read
but not write, and `zotero` can write and delete. Rerunning it is safe: it
never touches the files.

## 3. The tunnel hostname

In Cloudflare Zero Trust, on the tunnel that serves the other `*.majerus.us`
hostnames, add a public hostname:

- Subdomain `zotero-webdav`, domain `majerus.us`
- Service `HTTP`, URL `zotero-webdav.localdomain:80`

Don't add an Access application for it: the Zotero apps can't sign in
through Access, so WebDAV's own basic auth over HTTPS is the protection. If
Bot Fight Mode or a WAF rule challenges the apps (Verify Server fails with
a 403 from Cloudflare), add a WAF skip rule for this hostname.

Cloudflare caps a request body at 100 MB on the Free plan, so an attachment
larger than that can't be uploaded through the tunnel. The desktop on the LAN
uses the LAN address and isn't affected.

## 4. Switching Zotero over

Do these in order. Nothing is deleted from zotero.org, so the switch can be
undone by choosing Zotero storage again.

1. **Get every file onto the desktop first.** In Zotero desktop, Settings →
   Sync → File Syncing, set *Download files* for My Library to **at sync
   time**, click the sync button, and wait for it to finish. Zotero uploads
   to WebDAV only the files it has locally.
2. **Switch the desktop.** In the same pane, set *Sync attachment files in
   My Library using* to **WebDAV**:
   - Protocol `http`, URL `zotero-webdav.localdomain` (the workstation on the
     LAN). For a laptop that leaves home, use `https` and
     `zotero-webdav.majerus.us` instead.
   - Username `zotero`, password `ZOTERO_WEBDAV_PASSWORD` from `.env`.
   - Click **Verify Server**. It should report that file sync is set up. The
     `zotero` folder already exists, so it won't offer to create one.
3. **Sync.** Zotero uploads every attachment as `<key>.zip` and `<key>.prop`.
   With a few hundred attachments this takes some minutes. Tell papers-mcp's
   session when it finishes; it compares the file count on the server with
   the attachment count in Zotero.
4. **The phone apps.** In the iOS or Android Zotero app, Settings → Account →
   File Syncing → **WebDAV**:
   - URL `https://zotero-webdav.majerus.us`
   - Username `zotero`, password as above
   - Verify, then open a paper to check it downloads.
5. **zotero-mcp.** papers-mcp's session points zotero-mcp at the server
   (below) once steps 1–3 are done. It has to wait: with WebDAV settings,
   zotero-mcp's attach tools upload to WebDAV rather than zotero.org.
6. **zotero.org storage.** Leave the files there until the counts match and
   the apps open papers from WebDAV. After that the storage plan can lapse
   when its term ends.

## zotero-mcp's settings

On `zotero-mcp.localdomain`, in `/etc/zotero-mcp.env`:

```
ZOTERO_WEBDAV_URL=http://zotero-webdav.localdomain/zotero/
ZOTERO_WEBDAV_USERNAME=zotero
ZOTERO_WEBDAV_PASSWORD=<ZOTERO_WEBDAV_PASSWORD from .env>
```

then `sudo systemctl restart zotero-mcp.service`. Its attachment downloads
(`get_item_fulltext`, `read_pdf_pages`, `get_attachment_path`) and uploads
(`attach_file`, `add_item` with a PDF) then use the server directly.
