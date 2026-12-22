# IGPMS deployment

Procedures for the site's system administrators. Design background: SDD section 11.
The application servers (APP-1, APP-2) run the services as Podman containers under
systemd. MySQL 8.4 runs natively on the database servers (DB-1 primary, DB-2 replica).
No server needs internet access.

| Folder | Contents |
|---|---|
| `Containerfile` | The application image: every Node.js service and the web client |
| `systemd/` | `igpms@.service` (one service per instance), `igpms-poller@.service`, `igpms.target`, backup units and timers |
| `etc/` | Example settings for `/etc/igpms/*.env` |
| `bundle/` | `make-bundle.sh`, `sign-manifest.sh`, `verify-bundle.sh`, `install.sh` |
| `db/` | `migrate.sh`, `create-accounts.sh` |
| `backup/` | `igpms-backup.sh`, `igpms-binlog-stream.sh`, `backup.env.example` |

## 1. Site setup (once)

1. On the build host, make the release signing key pair. Keep the private key in the
   build host's protected store. Copy only the public key to the site:
   ```
   openssl ecparam -name prime256v1 -genkey -noout -out release-signing.pem
   openssl ec -in release-signing.pem -pubout -out release-signing.pub
   ```
2. On each APP server and the staging host, install by hand, after reading them:
   - `/etc/igpms/release-signing.pub`, mode 0644.
   - `/usr/local/sbin/igpms-verify-bundle`, a copy of `bundle/verify-bundle.sh`, mode 0755.
   Later releases are checked with these copies, never with the ones inside a bundle.
3. On DB-1, as a MySQL administrator: run the migrations, then create the service accounts.
   ```
   deploy/db/migrate.sh admin.cnf db/migrations --fresh
   deploy/db/create-accounts.sh admin.cnf 10.1.20.10:3306 '10.1.10.%' /root/igpms-secrets
   ```
   For the AI account, set `AI_DB_HOST` to DB-2 first. Copy the `*.db-url` files to
   `/etc/igpms/secrets/` on both APP servers (mode 0600). Copy `backup.cnf` to the DB servers.
4. On each APP server, place the site CA, the service certificates and keys, the web
   server certificate and the MFA key in `/etc/igpms/secrets/` (mode 0600, root).
   Then write `/etc/igpms/*.env` from `/etc/igpms/examples/` (created by the first install).
5. After the first install (section 2), create the first Super Administrator on one APP
   server. The tool asks for the password twice without echo, then prints a one-time MFA
   setup code:
   ```
   podman run --rm -it --network host --env-file /etc/igpms/common.env --env-file /etc/igpms/api.env \
     --env "IGPMS_OPS_ACTOR=$SUDO_USER@$(hostname)" --volume /etc/igpms/secrets:/etc/igpms/secrets:ro,Z \
     localhost/igpms:<version> node services/api/dist/tools/createAdmin.js \
     --username <name> --display-name "<full name>" --reason "<change ref>"
   ```
   At the first login in the web client, the administrator gives the password, then the setup
   code, and scans the QR code with an authenticator app. The code works for 72 hours. The
   tool refuses once an active Super Administrator exists; further users are added in the
   web client.

   If the only Super Administrator loses the phone or the password, the same command with
   `--recover <name> [--new-password] --reason "<ticket>"` unlocks the account, unlinks the
   authenticator, ends its sessions and prints a new setup code. It works only for users with
   the Super Administrator role, and both commands write to the audit log.

   Administration, AI deployment and change approval work only after a login with MFA
   (SDD 10.3). When updating a site whose administrators or approvers have no MFA yet, run
   `--recover` for each Super Administrator; once enrolled, they turn on MFA for the other
   administrators and approvers in the web client, which gives each one a setup code.
6. AI models arrive as signed packages (SDD 9.4). On AI-1, an AI engineer creates the
   signing key once and keeps the private key there, readable only by the AI engineers:
   ```
   node services/api/dist/tools/aiModel.js keygen --out /etc/igpms/ai-signing
   ```
   Copy the printed `.pub.pem` file, never the `.key.pem`, into `/etc/igpms/ai-trust/` on
   both APP servers through a site change (mode 0644). `install.sh` creates that folder (mode
   0755) and notes at each install while it holds no key. Several public keys may be trusted at once, so a
   new key can be added before the old one is removed.

   For each trained model, the engineer writes `manifest.json` in the package directory
   (format in SDD 9.4), signs it on AI-1 and copies the directory to an APP server:
   ```
   node services/api/dist/tools/aiModel.js sign --package <dir> --key /etc/igpms/ai-signing/igpms-ai-<id>.key.pem
   ```
   On the APP server, check and register it. Registration adds the model undeployed; its
   shadow run is started on the AI advisory page:
   ```
   podman run --rm --network host --env-file /etc/igpms/common.env --env-file /etc/igpms/api.env \
     --env "IGPMS_OPS_ACTOR=$SUDO_USER@$(hostname)" --volume /etc/igpms/secrets:/etc/igpms/secrets:ro,Z \
     --volume /etc/igpms/ai-trust:/etc/igpms/ai-trust:ro,Z --volume <dir>:/pkg:ro,Z \
     localhost/igpms:<version> node services/api/dist/tools/aiModel.js register \
     --package /pkg --reason "<change ref>"
   ```
   `verify --package /pkg` does the same checks without the database. A package that was
   changed after signing, is signed with an untrusted key, or reuses a registered name and
   version is refused and nothing changes. Keep registered packages in the site's model
   archive: the database holds the signed manifest, and the listed files only by hash.

## 2. Install or update a release (SDD 11.4)

1. Bring the bundle (`igpms-<version>.tar` and its `.sha256`) to the staging host on
   approved media. Check it there: unpack it into an empty folder, run
   `igpms-verify-bundle <folder>`, and scan it for malware.
2. On DB-1: take a backup (`systemctl start igpms-backup@full`), note its
   `backup_records` ID, then:
   ```
   deploy/db/migrate.sh admin.cnf <bundle>/db/migrations --backup-id <id>
   ```
   `migrate.sh` refuses to run without a successful backup from the last 24 hours, and
   refuses a database newer than the bundle.
3. On the standby APP server: `install.sh igpms-<version>.tar --restart --reason "<change ref>"`.
   Check `systemctl status igpms.target` and the dashboard on that server.
4. Move the virtual IP to the updated server, then install on the other server.
5. Record the update on the System page (Administration, Roles and system, Software updates):
   version, the manifest SHA-256 that `igpms-verify-bundle` printed in step 1, the hosts and
   the result. A failed or rolled-back update needs a note.

`install.sh` writes a `release.install` entry to the audit log. To roll back the
application, copy `/etc/igpms/release.env.previous` over `/etc/igpms/release.env` and run
`systemctl restart igpms.target`. To roll back the database, restore the backup from step 2.

## 3. Services

```
systemctl enable --now igpms.target
systemctl enable --now igpms-poller@S01-SIS-01.service      # one per safety controller
systemctl add-wants igpms.target igpms-poller@S01-SIS-01.service
journalctl -u igpms@api -f
```

The ingest, alarm, aggregation, notification, import and poller services take a MySQL lock,
so the copy on the standby server waits until the active one stops (SDD 11.1a). The API and
the web client run on both servers.

Import folders: docking stations drop files into `/var/lib/igpms/import/inbox/dock/<dock id>/`,
and the access control system into `.../inbox/access/<system id>/` (for example over SFTP
with a chrooted account per source). File formats: `services/import/src/records.ts`.
Results: `GET /api/v1/import-jobs`, and the `archive` and `rejected` folders.

### Broker settings that failover depends on

Ingest keeps a persistent MQTT session (`clean: false`, client ID `igpms-ingest-<site>`), so the
broker holds the gateways' QoS 1 batches while no ingest copy is connected, and the copy that
takes over receives them. In `mosquitto.conf`:

```
persistence true
max_queued_messages 20000     # default 1000 is about 10 s of batches at 20,000 tags
max_queued_bytes 0
```

With both APP servers behind the virtual IP, use one broker at a time (on the active server)
or a bridged pair; a session queued on a broker that is not reachable after failover is lost.
Measured with `scripts/failover/failover-test.js` against the development broker: takeover
about 5 s, no samples lost. Not yet measured with Mosquitto or a virtual IP move.

## 4. Backups (SDD 11.5)

On each DB server: install Percona XtraBackup 8.4 from the vendor's offline packages, write
`/etc/igpms/backup.env` from `backup/backup.env.example`, then:

```
cp deploy/systemd/igpms-backup* deploy/systemd/igpms-binlog-stream.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now igpms-binlog-stream.service igpms-backup-full.timer \
  igpms-backup-incremental.timer igpms-backup-binlog-ship.timer igpms-backup-prune.timer
systemctl enable --now igpms-backup-restore-test.timer   # on the server with spare disk
```

- Full backup nightly at 01:30 UTC, incremental at 07:30, 13:30 and 19:30. Both are encrypted
  by XtraBackup with `BACKUP_KEY_FILE`.
- The binary log streams to a local spool. Every 5 minutes closed logs are encrypted with the
  public key in `BINLOG_CERT` and moved to the NAS. Restoring them needs the private key, kept
  off the NAS and off the DB servers.
- The restore test, monthly, restores the newest chain to a private server with no network,
  checks the schema version and the audit log, and sets `verified_at` on the backups it used.
- The System page shows the backup history and flags a missing backup (26 hours) or restore
  test (35 days). A restore test done by hand can be recorded there.
- Each run is a row in `backup_records`; a failed run is a failed systemd unit as well.
- Keep the XtraBackup key and the binary log private key in two places away from the NAS.
  Without them the backups cannot be read.
