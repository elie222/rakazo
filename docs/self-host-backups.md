# Backup and restore

Back up the database and application data, keep encrypted copies off the server, and recover to
a snapshot or a moment in time. If you use Projects, back up the
[repositories and worktrees](#projects-repositories-and-worktrees) in the same window.

English | [简体中文](./zh-CN/self-host-backups.md)

## Keep the encryption key

Snapshots hold the database and the data directory, but not `ENCRYPTION_KEY` (or
`ENCRYPTION_MASTER_KEYS`, if set), which encrypts stored credentials and content. A restore
without the same key cannot read them. Keep a copy apart from the snapshots, for example in a
password manager, so one stolen backup does not carry both.

- **Installer, source checkout or production Compose:** the key is in the deployment's `.env`.
  Keep the whole file; a restored database volume also needs the passwords in it.
- **[Docker panel](./self-host.md#from-a-docker-panel):** the key was generated into the
  `secrets` volume. Print it with:

  ```bash
  docker compose exec api sh /run/rakazo-secrets/start sh -c 'printf "%s\n" "$ENCRYPTION_KEY"'
  ```

  To restore onto a new install, set `ENCRYPTION_KEY` in the panel before its first start. A value
  set there takes the place of a generated one.

If `MASTER_KEY_PROVIDER` wraps these keys in `.env`, a restore also needs access to that key
manager.

## Source checkout backups

```bash
./scripts/backup.sh
```

This dumps Postgres (`pg_dump`) and archives `data/` into `backups/<stamp>/`. Backup
directories have mode `0700`, and both artifacts have mode `0600`, including on reused paths.
A missing `data/` fails the backup; `RAKAZO_BACKUP_SKIP_HOMES=1` backs up only the database and
writes an empty archive that restore treats as omitted homes. A failed dump or archive leaves a
previous backup under the same stamp intact. Use a fresh stamp if the destination contains other
files. The script reserves `backups/.pending/` for work in progress. If a run is killed during
publication, check that no backup is running and recover `.pending/<stamp>/previous` if the
original stamp is missing before clearing that stamp's staging directory.

## Restore

For backups created by `scripts/backup.sh`, use an empty database in the development
Compose stack. Both scripts use the Postgres container’s `POSTGRES_USER` and `POSTGRES_DB` settings
(defaulting to `rakazo` in Compose). The script validates and extracts the homes archive in a clean sibling directory
before touching the database, then stops the API, worker, and supervisor. It rejects a `data/`
path that is a symlink or a non-directory. Stop bot computers and any other processes that
write to this database or tree before running the script.
The script waits up to 60 seconds for Postgres to accept connections. If it fails, the script prints
the command to read the Postgres logs and leaves the writers stopped.

The SQL import runs in one transaction and stops on the first error, including conflicts with
existing tables. An invalid archive or failed import leaves the current data tree unchanged.
After SQL succeeds, the script moves the current tree to `data.rollback.<random>/data`,
prints that path, and replaces `data/` with the saved tree. Files absent from the snapshot
do not remain in the active tree. A missing homes archive or an empty archive from omitted homes
leaves `data/` unchanged. An archive containing an empty `data/` directory replaces it with an
empty tree.

Application services start only after the import and tree replacement succeed. Once writer
shutdown starts, a later failure or interruption makes the script attempt to stop the API,
worker, and supervisor again. This includes services that started before final startup failed.
The script preserves the original failure status even if cleanup fails. If Docker cannot stop
the services, stop them before recovery.

A failure after the SQL commit cannot roll back the database automatically. Leave the
application stopped, preserve both trees, and recover a matching database before moving the
rollback tree back to `data/`. Keep a separate database backup from before recovery if you
need that rollback. This script does not consume the production snapshot's custom-format
`rakazo.dump` or `appdata.tgz`.

```bash
./scripts/restore.sh backups/<stamp>
```

## Production backups

For the single-VM production layout, install `infra/compose/backup-prod.sh` as
`/usr/local/sbin/rakazo-backup` and enable the supplied `rakazo-backup.timer`. It creates a verified
Postgres custom-format dump plus an application-data archive under `/var/backups/rakazo`, with mode
`0600`. It keeps up to `RAKAZO_BACKUP_KEEP` verified snapshots (default `3`), bounded by
`RAKAZO_BACKUP_MAX_GB` (default `50` GiB), and reserves `RAKAZO_BACKUP_MIN_FREE_GB` (default `5`
GiB) of free disk space. Before starting, it removes abandoned partial snapshots and excess history,
then checks capacity by scaling only the previous appdata archive by appdata source growth,
plus the previous database dump size. Snapshots without source-size
metadata use the raw source size for their initial estimate. It preserves the newest
verified snapshot when capacity is insufficient, caps output file sizes, and removes a failed run's
partial snapshot. Local snapshots alone do not survive losing the host; encrypt them and copy them
off-site as described below.

The scheduled backup uses `/srv/rakazo` by default. For another deployment directory, set
`RAKAZO_DEPLOY_DIR=/absolute/path/to/checkout` in a root-owned `/etc/rakazo/backup.env`
(mode `0600`). The service reads this optional file on each run; the script uses the selected
checkout's `.env` and production Compose file. If the stack was started with a custom `-p`,
set the same `COMPOSE_PROJECT_NAME` in that file. Set the retention and space settings there too.
When updating an existing installation, reinstall the script and units, then run
`systemctl daemon-reload`; pulling the repository does not update `/usr/local/sbin` copies.

### Published-images installs

The same script backs up an install made with `install-images.sh`, which has no checkout. Set
`RAKAZO_DEPLOY_DIR` to the directory holding `docker-compose.images.yml` and `.env`; with no
production Compose file there, the script uses `docker-compose.images.yml` and, when present,
`docker-compose.override.yml`. For any other set of files, list them in `RAKAZO_COMPOSE_FILE`, in
order, as paths inside the deployment directory, separated the way the
[updater](./self-host-upgrading.md#deployments-that-layer-a-compose-overlay) takes them. A list
already set in the deployment's `.env` for the updater is used as it is; a value in
`/etc/rakazo/backup.env` takes its place.

Fetch the script and units for the release you run, then enable the timer:

```bash
base=https://raw.githubusercontent.com/elie222/rakazo/vX.Y.Z/infra
sudo curl -fsSL "$base/compose/backup-prod.sh" -o /usr/local/sbin/rakazo-backup
sudo chmod 755 /usr/local/sbin/rakazo-backup
for unit in rakazo-backup.service rakazo-backup.timer; do
  sudo curl -fsSL "$base/systemd/$unit" -o "/etc/systemd/system/$unit"
done
sudo install -d -m 700 /etc/rakazo
printf '\nRAKAZO_DEPLOY_DIR=%s\n' "$PWD" | sudo tee -a /etc/rakazo/backup.env >/dev/null
sudo chmod 600 /etc/rakazo/backup.env
sudo systemctl daemon-reload
sudo systemctl enable --now rakazo-backup.timer
sudo systemctl start rakazo-backup.service
```

Run it from the deployment directory. The deployment directory is added to
`/etc/rakazo/backup.env` on a line of its own, without replacing settings already there. The
last command takes the first backup now, so a misconfiguration shows at once in
`journalctl -u rakazo-backup.service`. [Restoring](#restoring-an-encrypted-backup) says what to
change for this install. That first backup is plaintext until you set recipients as described under
[encrypted and off-site backups](#encrypted-and-off-site-backups); the drill reads encrypted
snapshots only. Its script is not part of this install. Where you keep the identity file, fetch
it and run it on an encrypted snapshot you copied there:

```bash
curl -fsSLO https://raw.githubusercontent.com/elie222/rakazo/vX.Y.Z/infra/compose/backup-drill.sh
bash backup-drill.sh ./<stamp> rakazo-backup.key
```

This stack runs Postgres 16, so the drill needs `pg_restore` 16 or newer. A file list in `.env`
that uses a `$` reference is refused, since the script does not expand it: set the plain list
in `/etc/rakazo/backup.env`.

For a dedicated backup disk, mount it persistently and bind its `backups` directory onto
`/var/backups` in `/etc/fstab`. Add `x-systemd.requires-mounts-for=/mnt/your-backup-volume` to the bind
mount options. Set `RAKAZO_BACKUP_REQUIRE_VOLUME=1` and add a service drop-in containing
`RequiresMountsFor=/var/backups` and `AssertPathIsMountPoint=/var/backups` under `[Unit]`. The script
then refuses to fall back to root storage if the mount is missing or points at the root filesystem.

## Encrypted and off-site backups

Backups are encrypted with [age](https://age-encryption.org) to public recipients only, so the host
can write backups it cannot read. Generate the key pair on a machine you control, not on the server,
and keep the identity file (the private key) offline, ideally with a second recipient held by
another operator:

```bash
age-keygen -pq -o rakazo-backup.key   # prints "Public key: age1pq1..."
```

`-pq` makes a hybrid post-quantum key, so backups copied today stay private if quantum computers
later break X25519. age refuses to mix post-quantum and classic recipients, so give every operator
a `-pq` key. This needs age 1.3 or newer wherever you generate keys, back up or restore; many
distribution packages are older, so `harden-host.sh` installs a current release on the server. When
replacing a classic key, keep its identity until every snapshot encrypted to it has expired. Then
set the public keys in
`/etc/rakazo/backup.env`, separated by spaces, or point at a recipients file with one key per line:

```env
RAKAZO_BACKUP_AGE_RECIPIENTS=age1pq1exampleprimaryrecipient age1pq1examplerecoveryrecipient
# or: RAKAZO_BACKUP_AGE_RECIPIENTS_FILE=/etc/rakazo/backup-recipients.txt
```

With recipients set, each snapshot holds `rakazo.dump.age`, `appdata.tgz.age`, `SOURCE_SIZE_KB`,
and `SHA256SUMS`. `pg_dump` and `tar` stream straight into age, so plaintext never touches disk.
Verification needs no private key: `pg_restore --list` and `tar -t` read the same plaintext stream
while it is encrypted, each file must carry an age header, and the checksums cover the encrypted
files.

Without recipients the backup stays plaintext as before, logs a warning, and the host check alerts
that the latest backup is not encrypted. After the first encrypted backup, a run without recipients
fails instead of quietly writing plaintext. Set `RAKAZO_BACKUP_ALLOW_PLAINTEXT=1` only to accept
plaintext on purpose; it also silences the host-check alert.

For an off-site copy, install `rclone` and set `RAKAZO_BACKUP_OFFSITE_REMOTE` to any
[rclone remote](https://rclone.org/overview/) and path, such as an S3-compatible bucket or an SFTP
server. Configure the remote with rclone's own settings in the same file, for example:

```env
RAKAZO_BACKUP_OFFSITE_REMOTE=offsite:rakazo-backups
RAKAZO_BACKUP_OFFSITE_KEEP=14
RCLONE_CONFIG_OFFSITE_TYPE=s3
RCLONE_CONFIG_OFFSITE_PROVIDER=Other
RCLONE_CONFIG_OFFSITE_ENDPOINT=https://s3.example.com
RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID=replace-me
RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY=replace-me
```

After each verified local snapshot, the encrypted files are uploaded to `<remote>/<stamp>/`,
checked with `rclone check`, and only then given `SHA256SUMS`, which marks the copy complete. Off-site copies require encryption. The remote
keeps the newest `RAKAZO_BACKUP_OFFSITE_KEEP` complete snapshots (default `14`), independent of
`RAKAZO_BACKUP_KEEP`; only stamp-named directories are removed. Set it to `0` to leave deletion to
the bucket's lifecycle rules, so the credentials need list, read and write but no delete permission. A failed upload keeps the
local snapshot but fails the service, so the backup alert fires.

## Restoring an encrypted backup

Run these where the identity file lives, never leaving it on the server. Fetch a snapshot with
`rclone copy offsite:rakazo-backups/<stamp> ./<stamp>` or `scp`, then run the drill, which checks the
checksums and decrypts each file into `pg_restore --list` and `tar -t` without writing plaintext
(it needs `age`, `pg_restore` of the server's major version or newer, which is 18 for the
production Compose file, and `tar`):

```bash
bash infra/compose/backup-drill.sh ./<stamp> rakazo-backup.key
```

**Never extract appdata over the active volume.** Files created after the snapshot would survive
and mix with the restored database. Extract into a clean sibling directory, then preserve the
old tree before replacing it. Pause automatic deploys and the updater during recovery. Stop
any other processes that write to this database or volume. Keep the application stopped if
any step fails.

Run these commands in one Bash session on the machine with the identity file. Replace the
snapshot and volume names first. `VOLUME` must name the volume the API currently mounts at
`/data`, which can differ when the stack uses another project name.

For a [published-images install](#published-images-installs), run the same steps from its
deployment directory in place of `/srv/rakazo`, with
`COMPOSE="sudo docker compose --env-file .env -f docker-compose.images.yml"` (add `-f` for each
overlay you layer) and `VOLUME=rakazo_appdata`. That stack's `supervisor` also writes to the
volume, so stop and start `api worker web supervisor` wherever the steps name `api worker web`.

```bash
set -euo pipefail
umask 077
COMPOSE="sudo docker compose --env-file .env -f infra/compose/docker-compose.prod.yml"
VOLUME=rakazo-prod_appdata

PSQL="$COMPOSE exec -T postgres sh -c 'psql -q -v ON_ERROR_STOP=1 -v db=\"\$POSTGRES_DB\" -v restore=\"\$POSTGRES_DB\"_restore -v previous=\"\$POSTGRES_DB\"_before_restore -U \"\$POSTGRES_USER\" -d postgres'"

ssh deploy@app.example.com "cd /srv/rakazo && $COMPOSE stop api worker web"

APPDATA="$(ssh deploy@app.example.com "sudo docker volume inspect -f '{{.Mountpoint}}' '$VOLUME'")"
RESTORE="$(ssh deploy@app.example.com "sudo mktemp -d '${APPDATA%/*}/rakazo-restore.XXXXXX'")"
ssh deploy@app.example.com "sudo mkdir '$RESTORE/staged'"
printf 'Record this rollback tree on deploy@app.example.com: %s/previous\n' "$RESTORE"
age -d -i rakazo-backup.key <stamp>/appdata.tgz.age | ssh deploy@app.example.com \
  "sudo tar -xzf - --numeric-owner -C '$RESTORE/staged'"

printf '%s\n' \
  'CREATE DATABASE :"restore";' \
  "ALTER DATABASE :\"restore\" SET timezone TO 'UTC';" |
  ssh deploy@app.example.com "cd /srv/rakazo && $PSQL"
age -d -i rakazo-backup.key <stamp>/rakazo.dump.age | ssh deploy@app.example.com \
  "cd /srv/rakazo && $COMPOSE exec -T postgres sh -c 'pg_restore --no-owner --exit-on-error --single-transaction -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\"_restore'"
printf '%s\n' \
  'BEGIN;' \
  'ALTER DATABASE :"db" RENAME TO :"previous";' \
  'ALTER DATABASE :"restore" RENAME TO :"db";' \
  'COMMIT;' |
  ssh deploy@app.example.com "cd /srv/rakazo && $PSQL"

ssh deploy@app.example.com \
  "sudo mv -- '$APPDATA' '$RESTORE/previous' && sudo mv -- '$RESTORE/staged' '$APPDATA'"
ssh deploy@app.example.com \
  "cd /srv/rakazo && $COMPOSE up -d --force-recreate --wait --pull never api worker web"
```

The archive must extract successfully before the SQL import starts. The clean staging directory
and the rollback tree sit beside the volume's active data directory, on the same filesystem.
Recreating the application containers makes them mount the replacement directory.

The snapshot loads into a new, empty database, `rakazo_restore`, so tables that migrations
added after the snapshot cannot get in its way. Names follow `POSTGRES_DB`, which is `rakazo`
by default; keep it to 48 bytes or fewer so the longer names stay distinct within PostgreSQL's
63-byte limit. Creating `rakazo_restore` stops if that name is taken. If anything fails up to
this point, the current database is unchanged. Before you try again, drop `rakazo_restore` only
if you confirm it is the copy an earlier attempt loaded.
The swap then renames the current database to `rakazo_before_restore` and the restored one to
`rakazo`, in one transaction. It changes nothing and stops if anything else is still connected
to the database, so wait for a running backup to finish first. It also stops if a
`rakazo_before_restore` from an earlier restore still exists. The final start applies any
migrations newer than the snapshot.
The snapshot holds the database's contents, not settings you added to the database itself with
`ALTER DATABASE ... SET` or `GRANT`/`REVOKE ... ON DATABASE`; reapply those after the swap.

The swap cannot include the directory switch. After it commits, a failed switch or startup can
leave the database and active tree out of sync. If startup fails, stop `api worker web` again,
including containers that did start.

Keep `rakazo_before_restore` and the printed `$RESTORE/previous` tree until you have checked the
restored application. Do not remove the Docker volume while you need the rollback tree. To roll
back, keep the application stopped and swap the databases back. In a new shell, set `COMPOSE`
and `PSQL` as at the start of the procedure first.

```bash
printf '%s\n' \
  'BEGIN;' \
  'ALTER DATABASE :"db" RENAME TO :"restore";' \
  'ALTER DATABASE :"previous" RENAME TO :"db";' \
  'COMMIT;' |
  ssh deploy@app.example.com "cd /srv/rakazo && $PSQL"
```

Then move the failed active tree to a separate path for diagnosis, move that attempt's
`$RESTORE/previous` tree back to `$APPDATA` and recreate the application containers. If the
first directory move failed, the old tree is still at `$APPDATA`. Inspect both paths before
moving anything. Switching the tree alone does not roll back the database. The rejected
database stays as `rakazo_restore`, and so does one left by a refused swap. Once you no longer
need it, drop it the way the next command drops the old one, with `:"restore"` in place of
`:"previous"`.

Once the restored application checks out, drop the old database to free its disk space:

```bash
printf '%s\n' 'DROP DATABASE :"previous";' | ssh deploy@app.example.com "cd /srv/rakazo && $PSQL"
```

Plaintext snapshots use `cat` in place of `age -d` and the filenames `rakazo.dump` and
`appdata.tgz`. Use the same clean-directory procedure.

To restore into a new stack, create the `rakazo_app` role before the procedure above. The
dump's row-level security policies name it, and on a new stack only the migration step would
create it, so `pg_restore` stops without it.

```bash
ssh deploy@app.example.com "cd /srv/rakazo && $COMPOSE up -d --wait postgres"
ssh deploy@app.example.com "cd /srv/rakazo && $COMPOSE exec -T postgres sh -c 'psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -c \"CREATE ROLE rakazo_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE\"'"
```

## Point-in-time recovery

The nightly backup can lose up to a day. Point-in-time recovery streams the database's write-ahead
log (WAL) to S3-compatible object storage and takes a base backup every 24 hours, so the database
can be restored to any moment in the last `PITR_RETAIN_DAYS` (default `7`) and a lost server costs
about a minute of writes. It covers the database only; keep the nightly backup for application
data. It is off by default and needs the production Compose file with Postgres 18.

The optional `pitr` service streams WAL with `pg_receivewal` over the internal `data` network,
using a replication-only login and a replication slot, and uploads from its own network, so
Postgres keeps no internet access. Postgres closes a WAL segment at least every minute while
anything is written (`archive_timeout`). Each segment and base backup is encrypted with
[age](https://age-encryption.org) to public recipients before it leaves the container, as the
nightly backup is, so the server cannot read its own backups. You can use the same recipients.

The slot keeps WAL that has not reached the sidecar, so a sidecar restart leaves no gap. Disk use
stays bounded if uploads stall: the sidecar holds at most `PITR_MAX_WAL_GB` (default `4`) of
compressed WAL waiting to upload, then pauses streaming, and Postgres keeps at most that much again
for the slot (`max_slot_wal_keep_size`). Beyond that Postgres drops the slot's WAL, recovery has a
gap, and the sidecar takes a new base backup once it reconnects.

Use a bucket of its own. Its credentials need to list, read, write and delete objects in it;
deletes only remove backups older than the retention window. With `PITR_RETAIN_DAYS=0` nothing is
deleted, so no delete permission is needed and the bucket's lifecycle rules handle expiry. Add to
`.env`:

```env
COMPOSE_PROFILES=pitr
PITR_DATABASE_PASSWORD=replace-with-openssl-rand-hex-24
PITR_BUCKET=example-rakazo-pitr
PITR_ENDPOINT=https://s3.example.com
PITR_REGION=example-region
PITR_ACCESS_KEY_ID=replace-me
PITR_SECRET_ACCESS_KEY=replace-me
PITR_AGE_RECIPIENTS=age1pq1exampleprimaryrecipient age1pq1examplerecoveryrecipient
# Optional: PITR_PREFIX (a key prefix), PITR_PATH_STYLE=true (path-style bucket addressing),
# PITR_RETAIN_DAYS, PITR_MAX_WAL_GB.
```

`COMPOSE_PROFILES` is comma-separated; with the updater it is `updater,pitr`. Leave `PITR_ENDPOINT`
unset for AWS S3. Then turn it on from the checkout:

```bash
sudo infra/compose/pitr.sh enable
```

This creates the `rakazo_pitr` replication login, allows it in `pg_hba.conf`, sets
`archive_timeout` and `max_slot_wal_keep_size`, and reloads Postgres without restarting it. The
sidecar then takes its first base backup. Run `enable` again after changing `PITR_DATABASE_PASSWORD`
or `PITR_MAX_WAL_GB`, or after moving Postgres to a new cluster. Uploads are grouped by the
cluster's system identifier, so a new cluster never overwrites an old one's WAL.

The sidecar's health check fails when an upload has waited over ten minutes, streaming is paused,
nothing is streaming from the slot, or the last base backup is over 30 hours old. With
`RAKAZO_MONITOR_COMPOSE_PROJECT` set, the host check alerts on it. For details:

```bash
sudo docker compose --env-file .env -f infra/compose/docker-compose.prod.yml exec pitr rakazo-pitr health
```

Restores run on any machine with Docker and this checkout. The identity comes on stdin and stays in
memory inside the restore container. Prove the latest point restores, into a scratch volume that is
removed afterwards. Run it after enabling, after changing the PITR scripts, and periodically:

```bash
sudo infra/compose/pitr.sh drill < rakazo-backup.key
```

Away from the server, set `PITR_ENV_FILE` to a file holding only the `PITR_` storage settings. To
recover production to a moment, stop everything that writes to the database and restore into its
volume. The current cluster is moved aside inside the volume, not deleted. The time is read as UTC
unless it names a zone:

```bash
COMPOSE="sudo docker compose --env-file .env -f infra/compose/docker-compose.prod.yml"
ssh deploy@app.example.com "cd /srv/rakazo && $COMPOSE stop api worker web pitr postgres"
ssh deploy@app.example.com \
  "cd /srv/rakazo && sudo infra/compose/pitr.sh restore '2026-01-31 09:41:00+00' rakazo-prod_postgres" \
  < rakazo-backup.key
ssh deploy@app.example.com "cd /srv/rakazo && $COMPOSE up -d --wait"
```

The restore uses the newest base backup that finished before the target, replays WAL up to it, and
promotes the result, which starts a new timeline; the sidecar takes a fresh base backup for it. Pause
CI deploys during recovery. Once the restored database checks out, remove the old cluster:

```bash
ssh deploy@app.example.com \
  "cd /srv/rakazo && $COMPOSE run --rm --no-deps --entrypoint sh postgres -c 'rm -rf \"\$PGDATA\".before-restore-*'"
```

To turn it off, remove `pitr` from `COMPOSE_PROFILES`, then run `sudo infra/compose/pitr.sh disable`.
It removes the sidecar, the slot (so Postgres stops keeping WAL for it), the login and the
settings. Uploaded backups stay in the bucket.

## Projects repositories and worktrees

A task needs its database records, the dedicated repository including `.git/worktrees`,
and the task files on disk. The clone holds pinned commits even after the branch advances.
The state directory holds uncommitted edits, prior `gen-*` directories and
`.recovery-ops.json` receipts. Keep the entire directory, including dotfiles.
A fresh clone and an exported patch cannot reconstruct this state.

### Take a matching backup

1. Record the application version, repository paths, state path, mount mappings and
   service user and group IDs. Keep the [keys](#keep-the-encryption-key) separately.
2. Let tasks finish and stop all writers, including the API, workers, supervisor,
   bot computers and any tools editing the repositories. Keep Postgres running.
3. Dump the database as its owner and back up the application data while writers
   remain stopped. For source Compose use [the source backup](#source-checkout-backups)
   with homes included. For production use a manual `pg_dump -Fc` and an archive of
   the data volume. The production backup job needs a running API and omits external
   Projects paths.
4. In the same stopped interval, archive every dedicated clone and any external
   `RAKAZO_WORKSPACE_STATE_DIR`. The default `<DATA_DIR>/dev-workspaces` is already
   in a complete data backup. Include it only once.

This Bash example uses GNU tar and one clone with external state. Set both paths to
absolute host directories. Use real directories, since tar stores symlinks as links.
Keep the destination outside all source trees. Use a self-contained clone. Linked
checkouts, separate Git directories and shared object stores need their external
metadata and objects backed up too. This example refuses those layouts.

```bash
(
  set -eu
  umask 077
  clone=/srv/code/demo
  state=/srv/rakazo-state
  for path in "$clone" "$state"; do
    test -d "$path"
    test ! -L "$path"
  done
  test -d "$clone/.git"
  test ! -L "$clone/.git"
  test ! -L "$clone/.git/objects"
  test ! -e "$clone/.git/objects/info/alternates"
  test ! -e "$clone/.git/commondir"
  backup_dir=$(mktemp -d /var/backups/projects.XXXXXXXX)
  echo "$backup_dir"
  snapshot="$backup_dir/projects.tgz"
  tar -czf "$snapshot" --numeric-owner -C / "${clone#/}" "${state#/}"
  tar -dzf "$snapshot" -C /
  cd "$backup_dir"
  sha256sum projects.tgz > SHA256SUMS
)
```

Check every step before restarting writers. Store the archive and its checksum with
the matching database and data backup, encrypted off-site. A database restored to
a later point in time may refer to edits or worktrees absent from this snapshot.

### Rehearse the restore

Use an isolated machine with the same paths and no access to production mounts.
Git stores absolute links in both directions. Running `git worktree repair` in a
copy can rewrite the original checkout. Running `git worktree prune` while a mount
is missing can delete the registrations. Keep Git away from staged copies.

1. Stop writers. Verify the trusted archive with `sha256sum -c SHA256SUMS`.
   Extract into an empty staging directory with `tar -xzpf projects.tgz --numeric-owner -C "$stage"`.
   Compare with `tar -dzf projects.tgz -C "$stage"`. Use an account that can restore ownership.
2. Keep existing trees intact for rollback. Move them aside before placing the
   restored trees at their original absolute paths. Preserve owners, permissions
   and mount points as seen by the service. Restore all external paths before
   using [the source restore script](#restore), which starts services automatically.
   For a manual restore, restore application data and import the dump into an empty
   database with the required roles and keys before starting any service.
3. As the database owner, compare the following inventory with the backup. Run
   Git checks as the service user in the same mount namespace as the API.

```sql
COPY (SELECT t.id, t."workspacePath", t."baseCommit", p."repositoryPath"
  FROM dev_tasks t JOIN dev_projects p ON p.id = t."projectId"
  WHERE t."workspacePath" IS NOT NULL ORDER BY t.id) TO STDOUT;
```

For each row, use the repository and workspace paths as `repo` and `worktree`.
Confirm the registration, matching base commit and expected edits.

```bash
git -C "$repo" worktree list --porcelain
git -C "$worktree" rev-parse HEAD
GIT_OPTIONAL_LOCKS=0 git -C "$worktree" status --short --untracked-files=all
```

Resume two tasks and compare their plans, diffs, feedback and checks. If anything
disagrees, stop writers, preserve the evidence and restore a matching set together.
Avoid resetting or cleaning a task to dismiss a warning.

Run [the filesystem drill](../scripts/projects-recovery-drill.sh) with
`./scripts/projects-recovery-drill.sh` on Linux. It creates temporary repositories,
detects a missing generation and a changed untracked file, then restores the original
edits and registrations. Test your database and keys separately on the isolated host.

## Moving an account between installs

To move from Rakazo Cloud to your own install (or back), use **Settings → Export data** on the
old install and **Import data** on the new one. The export is a zip of every space you belong
to: bots, chats, files, memory, routines, skills, bot workspace files and, in spaces you own,
the board. Content is decrypted inside the zip, so keep it private. Importing creates new
spaces you own. Routines arrive switched off. Credentials and connections (model keys, apps,
MCP servers, messaging) stay behind, so connect them again on the new install. Workspace files
over 8 MiB are left out, the export must stay under 4 GiB, and the upload must finish within
the server's request timeout (5 minutes by default in Node).

To move whole Spaces with their members, ids and credentials between two installs you operate,
see [Moving Spaces between installs](self-host-space-transfer.md).
