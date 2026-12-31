# Storage and encryption

Decide where files and bot homes live, how content is encrypted at rest, and how large uploads
may be.

## Data directory

`DATA_DIR` (`/data` in the Compose files, `./data` in a source checkout) holds uploaded and
generated files, bot homes and caches. By default the API and worker must share it and it must
persist. Bot homes and new artifacts can live in [object storage](#bot-homes-in-object-storage)
instead.

**With object storage from the first start**, nothing under `DATA_DIR` needs to be shared or to
survive a restart, so each API and worker replica can use its own scratch directory (a Pod's
`emptyDir`, for example), except for Docker computers, described below the table:

| Path                                           | What it holds with object storage                                                                                                           |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `homes/`, `home-revisions/`, `home-downloads/` | A cache of bot homes, downloaded again when missing or older than the bucket.                                                               |
| `staging/`                                     | Scratch for saves, removed at startup. It needs free space for the largest home you want saved.                                             |
| `mcp-packages/`                                | Packages each process installs on first use; set `MCP_PACKAGES_DIR` to put them elsewhere.                                                  |
| `artifacts/`, `push-tokens/`                   | Nothing new. Only an install that started without object storage has files here; see [shared storage migration](#shared-storage-migration). |
| `pi-sessions/`                                 | Only with `PI_SESSION_RECORDING=true`. Each process keeps its own files, so leave it off or share the directory.                            |

Docker computers mount their cached home straight from the Docker host's `DATA_DIR/homes`, so the
API and worker that start them need that directory on the same host. Remote computer providers,
including Kubernetes with `OBJECT_STORAGE_BUCKET` set, copy the workspace through the server and
need no shared directory.

## Content encryption

Rakazo encrypts chat messages, thread events, compacted history summaries, memory documents and
their revisions, and uploaded or generated files before they reach PostgreSQL or `DATA_DIR`.
Names, ids, timestamps and other metadata stay readable. Credentials are always encrypted,
whatever this setting says. Details and the threat model are in
[content encryption](./content-encryption.md).

**The key.** Content is encrypted under keys derived from `ENCRYPTION_KEY` (and
`ENCRYPTION_MASTER_KEYS`, if set). Without them, a backup of the database and `DATA_DIR` cannot
be read, by you or by anyone else. `install-images.sh` says so once, when it generates the key:

```text
Back up ENCRYPTION_KEY from /path/to/rakazo/.env. Encrypted content cannot be recovered without it.
```

It never prints the key. Store a copy somewhere other than the server and its backups.

**The switch.** `CONTENT_ENCRYPTION=on|off` in `.env`:

| Install                                                                     | Unset means                                      |
| --------------------------------------------------------------------------- | ------------------------------------------------ |
| Compose files, published images, Railway                                    | `on`                                             |
| Desktop app, **This computer**                                              | `off` (the computer's disk encryption covers it) |
| Source checkout with `NODE_ENV=development` or `RAKAZO_ALLOW_DEV_SECRETS=1` | `off`                                            |

With `off`, new content and files are stored readable, so you can query your own database
directly and a lost key cannot lose them. Content encrypted earlier still reads with the key, so
switching off never makes data unreadable. To convert it too, run `content-encryption decrypt`.
Any other value stops the API and worker at startup.

To switch on later, set `CONTENT_ENCRYPTION=on`, restart, then encrypt what was stored while
it was off. From the published-images folder (other stacks use their own Compose file):

```bash
docker compose -f docker-compose.images.yml exec api pnpm --filter @rakazo/api content-encryption migrate
docker compose -f docker-compose.images.yml exec api pnpm --filter @rakazo/api content-encryption status
```

Search works in both modes and while rows are mixed.

**Reading your data.** `content-encryption export` writes decrypted threads, messages, memory
documents and revisions as JSON lines. It reads the whole database by default; narrow it with
`--space <id>`, `--thread <id>` or `--bot <id>`. It only reads.

```bash
docker compose -f docker-compose.images.yml exec -T api \
  pnpm -s --filter @rakazo/api content-encryption export --bot <bot id> > rakazo-export.jsonl
```

The export is plaintext: store it like the database itself. Files are not included; use
`content-encryption decrypt` to make them readable on disk.

New credentials use versioned AES-GCM with per-record salt and row-bound AAD. Legacy ciphertext stays readable.

## Bot homes in object storage

Each bot computer has a home: its files, logged-in browser profiles and CLI tokens. By default
homes live under `DATA_DIR/homes` on the server. Set `OBJECT_STORAGE_BUCKET` to keep them in any
S3-compatible bucket or an Azure Blob Storage container instead, so `DATA_DIR` is only a cache and
API and worker hosts no longer need a shared disk for homes. Leave it unset to keep homes on local disk, as before.
The same connection also stores new artifacts; see [shared storage migration](#shared-storage-migration)
for migrating existing files and push registrations.

```env
OBJECT_STORAGE_BUCKET=rakazo-homes
OBJECT_STORAGE_ENDPOINT=https://storage.example.com
OBJECT_STORAGE_REGION=us-east-1
OBJECT_STORAGE_ACCESS_KEY_ID=replace-me
OBJECT_STORAGE_SECRET_ACCESS_KEY=replace-me
# Optional: s3 (the default) or azure-blob, below.
OBJECT_STORAGE_PROTOCOL=s3
# Optional: a key prefix, when the bucket holds anything else.
OBJECT_STORAGE_PREFIX=
# Optional: true for services that address buckets in the path rather than the host name.
OBJECT_STORAGE_PATH_STYLE=false
```

**An AWS IAM role instead of an access key.** Where the platform gives each workload an identity
token, such as IAM roles for service accounts on EKS, Rakazo can exchange it for temporary
credentials, so no access key is stored:

```env
OBJECT_STORAGE_BUCKET=rakazo-homes
OBJECT_STORAGE_REGION=us-east-1
OBJECT_STORAGE_AUTH=federated-identity
# The role to assume.
OBJECT_STORAGE_CLIENT_ID=arn:aws:iam::123456789012:role/rakazo-storage
# Where EKS mounts the token in a Pod.
OBJECT_STORAGE_FEDERATED_TOKEN_FILE=/var/run/secrets/eks.amazonaws.com/serviceaccount/token
```

The API and worker both need the token and network access to AWS STS in that region, and the role's
trust policy must accept their service account. Rakazo uses only the role and token named here,
never other AWS credentials it finds on the host. EKS Pod Identity and EC2 instance roles are not
supported. Google Cloud Storage's S3-compatible API needs an HMAC key, set as the access key.

**Azure Blob Storage.** Azure Blob is not S3-compatible, so it has its own backend. Set
`OBJECT_STORAGE_PROTOCOL=azure-blob` and reuse the same settings: the bucket is the container name,
the access key ID is the storage account name and the secret access key is one of the account's
access keys. `OBJECT_STORAGE_ENDPOINT` is optional and is the account URL, for example
`http://127.0.0.1:10000/devstoreaccount1` for a local emulator or the account's URL in a sovereign
cloud; it defaults to `https://<account>.blob.core.windows.net`. `OBJECT_STORAGE_REGION` and
`OBJECT_STORAGE_PATH_STYLE` do not apply. The container must already exist. For the versioning and lifecycle
advice below, use the account's blob versioning and lifecycle management.

```env
OBJECT_STORAGE_PROTOCOL=azure-blob
OBJECT_STORAGE_BUCKET=rakazo-homes
OBJECT_STORAGE_ACCESS_KEY_ID=mystorageaccount
OBJECT_STORAGE_SECRET_ACCESS_KEY=replace-me
```

**Entra ID instead of the account key.** `OBJECT_STORAGE_AUTH` selects how the backend
authenticates, so no account key needs to live in the configuration. The access key ID keeps its
meaning — the storage account name — for every kind, and each kind adds its own settings:

| `OBJECT_STORAGE_AUTH` | Settings                                                                                                                | Use                                                                      |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| unset (default)       | `OBJECT_STORAGE_SECRET_ACCESS_KEY` (the account key)                                                                    | the account key, as above                                                |
| `client-secret`       | `OBJECT_STORAGE_TENANT`, `OBJECT_STORAGE_CLIENT_ID`, `OBJECT_STORAGE_SECRET_ACCESS_KEY` (the client secret)             | a service principal with a secret                                        |
| `client-certificate`  | `OBJECT_STORAGE_TENANT`, `OBJECT_STORAGE_CLIENT_ID`, `OBJECT_STORAGE_CERTIFICATE` (a PEM bundle path or the PEM itself) | a service principal with a certificate                                   |
| `federated-identity`  | `OBJECT_STORAGE_TENANT`, `OBJECT_STORAGE_CLIENT_ID`, `OBJECT_STORAGE_FEDERATED_TOKEN_FILE`                              | workload identity federation, such as a Kubernetes service account token |
| `managed-identity`    | `OBJECT_STORAGE_CLIENT_ID` optional (user-assigned)                                                                     | a managed identity on the host                                           |

```env
OBJECT_STORAGE_PROTOCOL=azure-blob
OBJECT_STORAGE_BUCKET=rakazo-homes
OBJECT_STORAGE_ACCESS_KEY_ID=mystorageaccount
OBJECT_STORAGE_AUTH=client-secret
OBJECT_STORAGE_TENANT=00000000-0000-0000-0000-000000000000
OBJECT_STORAGE_CLIENT_ID=11111111-1111-1111-1111-111111111111
OBJECT_STORAGE_SECRET_ACCESS_KEY=replace-me
```

Whatever the identity is, give it the **Storage Blob Data Contributor** role on the storage
account (or a narrower custom role with the same data actions). Entra ID tokens travel over TLS
only, so these kinds need an `https` endpoint or the default account URL; a plain-`http`
emulator endpoint keeps working with the account key. A certificate or federated-token file is
read when the server starts, so under Compose it must be mounted into the containers and named
by its in-container path.

Only the API and worker read these settings. Bot computers never receive the credentials or
links to stored objects; files still reach them through the server, as before. The settings
apply to every provider, including Docker computers, which keep mounting their cached home.

**Encryption.** Homes are encrypted on the server before upload, whatever `CONTENT_ENCRYPTION`
says; the bucket only ever holds ciphertext. Each home has its own random data key, kept on the
computer's database row and wrapped by its space's content key (see
[content encryption](./content-encryption.md)). Each stored revision is one object, sealed in
authenticated segments bound to that home and revision, so a modified, truncated or swapped
object fails to restore instead of restoring the wrong files. Object keys are random ids
(`homes/<id>/<revision>`) that name no bot, user or space. Back up the database and the
encryption keys as before: the bucket cannot be read without them.

**The bucket.** Use a private bucket, or a prefix of one, for this deployment alone: the worker
deletes objects under `homes/` that no home in this database owns. Block public access. The
credentials need to read, write, list and delete objects in it, and nothing else. Turn on bucket
versioning, with a lifecycle rule that expires noncurrent versions after your backup window, so
a mistaken deletion can be undone. `scripts/backup.sh` does not copy the bucket; versioning, or the
service's own replication, is its backup.

**What is stored.** Each save uploads the whole home as one object (in parts of up to 16 MiB for
large homes) and then deletes the previous one, so a home costs about one object however many
files it has. Homes are saved when a run finishes or fails, before a computer stops, and before
it sleeps, as before.

**Deleting.** Deleting a bot with its own computer, or a space (including the personal spaces
removed with an account), deletes each home's key with its computer's row, so the stored objects
become unreadable at once. The worker deletes those
objects within the hour, along with any revision an interrupted save left behind.

**The cache.** `DATA_DIR/homes` holds a copy of homes in use. A copy whose revision matches the
bucket is downloaded again whenever it is missing, so you can remove it. Docker computers work
directly in their copy until their next save, so only remove the copy of a Docker computer that
is stopped. Remote computers save straight from their files to the bucket. Each API and worker
cleans its local cache at startup and every ten minutes. The idle cutoff is an hour, or fifteen
minutes when less than 25% of the disk is free. Homes never saved to the bucket keep their only copy.

If a remote checkpoint wins a race with an import, the server keeps the conflicting import in
version history before opening the checkpoint or clearing the idle copy. If saving fails, cleanup
leaves the edit in place for a later attempt. If the rejected import is too large to save,
the server sets its local copy aside in `DATA_DIR/homes/.recovery-*/<home key>` instead.
An operator can recover files there until the next cleanup after the same idle cutoff.
Import staging lives beside the homes so that scratch storage can use a separate volume.

**Saving large homes.** A save streams files through `DATA_DIR/staging` on the data volume,
so memory use does not grow with file or home size. A computer with more than 20 GiB (the
default; see below) or a million files, or more than the volume has free, is not saved and keeps
running unsaved. A system note in each bot’s thread asks you to remove large or unneeded files.
The worker also logs `computer.sleep_deferred` with reason `too_large` or `too_many_files`. Saves
leave out rebuildable caches, dependencies (`node_modules` and `.venv`), build output (`.next`
and `.turbo`), logs and core dump files. These files stay on the running computer but are absent
on a fresh restore.
Docker, Kubernetes and Railway put tool caches under `/tmp/rakazo-cache`, outside the saved home.
Staging left by a killed process is removed at startup and by the worker within minutes.

`WORKSPACE_SAVE_MAX_GB` sets the size limit in GiB. It defaults to `20` and accepts a positive
number up to `100`, such as `40` or `0.5`; `0`, negative, non-numeric and larger values stop the
API and worker at start. 100 GiB is the most a saved home can be restored from. The file limit
stays one million. Set it in `.env` for both the API and the worker, then restart them. For staged
saves, keep the data volume larger than the limit. See incremental remote backups below.

### Compressed home backups

Deploy a release with the compressed home reader to every API, worker and recovery host
before setting `HOME_STORAGE_COMPRESSION=zstd`. Leave it unset during a rolling upgrade.
New object storage saves then compress blocks of up to 2 MiB before encryption, keeping
incompressible blocks raw. Each save reads the uploaded object back and verifies the
uncompressed archive digest before publishing it. Budget for that extra download.
The save limit still applies to the original file bytes. Each revision remains a full copy.

Unset the variable to resume writing the original format. Both formats remain readable.
Keep reader support while any compressed revision is retained, including older versions
and copies transferred to another deployment.

### Incremental remote backups

Leave `HOME_STORAGE_INCREMENTAL` unset during upgrades. Every API, worker,
recovery host and transfer destination must support incremental reads before
you enable writes. Set `HOME_STORAGE_INCREMENTAL=true` alongside
`HOME_STORAGE_COMPRESSION=zstd` to opt in for remote exports to object storage.

With these settings, Boat exports stream into encrypted blocks without staging. Cold restores of incremental backups stream back to the guest
without a full server checkout. Set `WORKSPACE_SAVE_MAX_GB` consistently on all writers
(up to 100 GiB). This still counts uncompressed files. Allow guest space for
archive transfer and extraction, and budget for a full verification read on
the first save of each UTC day. Other providers and local home edits still need staging space.

For a single-workspace pilot, use `HOME_STORAGE_INCREMENTAL=sha256:<digest>`
instead of `true`. Compute the lowercase SHA-256 hex digest of the exact UTF-8
computer home key without a trailing newline. Use the same setting on each
writer. Only that home can reuse guest files and write incremental revisions.
Other values disable incremental writes. Check `home.incremental` on
`home.storage.uploaded` to confirm the format actually written.

A revision stores an encrypted list of independently encrypted parts. Changed
saves can reuse matching parts from one earlier save of the same computer that
UTC day. The writer can switch to a newer group of parts when it holds more
data. If two substantial groups stay unchanged across edits, the writer can
combine them in one full upload so future edits can reuse both. A new UTC day
starts an independent baseline. The sweep keeps baseline parts while any
retained revision depends on them. Include the entire home prefix in copies.

Boat computers send files of at least 2 MiB in parts of 8 MiB, and leave out
the parts a backup already holds. The worker sends digests of the stored parts'
hashes. The computer hashes each part and names it when it is already stored,
so changes are found from contents and never from timestamps. A large file that
changed, or whose copy was interrupted, sends only what is missing. Smaller
files are grouped into packs of about 4 MiB, at most 8 MiB, handled the same
way: an edit to one sends its pack. The first save of each UTC day builds its new baseline
by copying unchanged parts within object storage, checking each against its
hash. A part that cannot be read makes that save copy everything from the
computer. This needs `python3` in the guest; without it every save copies
everything. The full workspace still counts toward save limits. Track
the savings with `computer.workspace_archive` and its `reusedBytes` field.

A streamed save that is interrupted, for example because a bot needs its
computer or the worker restarts, leaves an encrypted record of the parts it
stored. The next save within 20 hours continues from them, however often it is
interrupted. `home.resumed` on `home.storage.uploaded` shows that it did. The
sweep removes parts that no save picked up after a day.

Each part a streamed save writes is read back at once. For staged saves, the
first save of each UTC day is read back in full before publication, and later
saves that day read back their index and the parts they wrote. Reused parts
were read back when they were written, so these saves only confirm that each
is still stored at its recorded size, and upload any that is not. An unchanged
workspace is compared by content hash. Damage that keeps a part's size is
therefore repaired by the next day's first save, or found by a restore.
`home.verify.full` on `home.storage.uploaded` shows which check ran.
Allow for more object requests. Monitor `home.reused.bytes` for the uncompressed
bytes reused and `home.object.bytes` for bytes written on uploaded revisions.

Unset the incremental flag to return to single-object writes. Keep compatible
readers until all incremental revisions and their backups expire.

### Moving existing homes

After setting the bucket, restart the API and worker. Each home is uploaded the next time it is
saved; until then its local copy is used. To upload the rest at once, run this where `DATA_DIR`
is mounted. It skips homes already stored, so it can be stopped and run again. Each upload is
downloaded and checked before the home counts as moved. It never deletes local files.

```bash
docker compose -f docker-compose.images.yml exec api pnpm --filter @rakazo/api home-storage migrate --dry-run
docker compose -f docker-compose.images.yml exec api pnpm --filter @rakazo/api home-storage migrate
```

Homes listed as having no computer belong to bots that no longer exist; they are left alone.
Once a run reports no failures and nothing left to upload, remove the local copies: stop Docker
computers, stop the API and worker, move `DATA_DIR/homes` and `DATA_DIR/home-revisions` aside,
start them again and check a few bots' files, then delete the moved directories.

### Keeping homes on local disk

`HOME_STORAGE=local` keeps homes under `DATA_DIR/homes` even when object storage is configured,
so the bucket holds only files and other uploads. Saving a home is then a local write, which
matters on a small server where many bots share a large home. The default, `object`, stores
homes in the bucket whenever it is set. Local homes have no copy off the server, so back up
`DATA_DIR` yourself.

The API and worker must share the same persistent data volume in local mode. To switch an
existing deployment, stop the computers and wait for their final saves to finish. Then stop all
API and worker replicas and leave the database and storage running. Run the conversion on the
shared data volume while the home writers are stopped:

```sh
docker compose -f docker-compose.images.yml stop api worker
docker compose -f docker-compose.images.yml run --rm --no-deps api pnpm --filter @rakazo/api home-storage localize --dry-run
docker compose -f docker-compose.images.yml run --rm --no-deps api pnpm --filter @rakazo/api home-storage localize
```

The dry run lists candidates. After a successful conversion, set `HOME_STORAGE=local` in
`.env` and recreate the API and worker with `docker compose up -d api worker` using the same
Compose file. Keep the bucket's stored revisions for recovery and version history.

To return to object storage, stop the computers and home writers the same way. Run
`home-storage migrate` in the one-off API container while `HOME_STORAGE=local` is still set.
This uploads and verifies all local homes, including edits to homes previously stored in the
bucket. If interrupted, run it again before switching modes. After it succeeds, set
`HOME_STORAGE=object` and recreate the API and worker. Space transfers require object mode so
the transfer includes the current homes.

## Shared storage migration

Push notification registrations now live in Postgres, encrypted with `ENCRYPTION_KEY`.
The same key must be configured on every API and worker replica. Registrations remain
bound to their authenticated session; deleting an account also deletes its registration.

With `OBJECT_STORAGE_BUCKET` configured, new artifact contents use the existing
object storage connection alongside computer homes. Artifact contents are always encrypted
before upload using the space's content key and authenticated segments bound to the
artifact identity. This applies even with `CONTENT_ENCRYPTION=off`. Metadata and access
checks remain in Postgres; clients and sandboxes receive neither bucket credentials nor
public object URLs. Without object storage, artifacts continue using the local volume.
Pictures shown on pages are stored, encrypted and migrated the same way as other artifacts.

Existing artifact rows continue reading their local files until migrated. Before spreading
API or worker replicas across machines, migrate files from every original application
volume. Back up the database and volume first. Deploy the schema migration and the new
application version, then stop **all API and worker processes**, including old releases,
while running the following commands from a maintenance container with the original volume,
`DATABASE_URL`, `ENCRYPTION_KEY`, content master keys, and object storage configuration:

```sh
# Published image (run from /app/apps/api):
node dist/cli/shared-storage.js artifacts --dry-run
node dist/cli/shared-storage.js artifacts
node dist/cli/shared-storage.js push-tokens --dry-run
node dist/cli/shared-storage.js push-tokens

# Source checkout equivalents:
pnpm --filter @rakazo/api shared-storage artifacts
pnpm --filter @rakazo/api shared-storage push-tokens
```

The artifact migration uploads and decrypts each file to verify it before conditionally
updating its database storage key. It keeps the original local files and skips rows already
migrated, so interrupted runs can resume. A database failure after upload can leave an
unreferenced object; do not delete objects blindly after a failed migration. Keep local
originals until the migration is complete and verified. Files absent from the mounted volume
are counted as pending while migration continues for files present on that volume. Run the
command on each original volume, then run `artifacts --dry-run` again and require `pending: 0`
before starting independent replicas. Object-backed artifacts require
object storage to remain configured; old application versions cannot read their new keys.
The local content-encryption CLI operates on local artifacts only; object artifacts stay
encrypted and retain access through the key versions referenced in their headers.

The push import preserves registrations with a live session, skips missing/expired or
sessionless registrations, accounts already registered in Postgres, and devices owned by any
existing database registration. Import never hands a device back to an older account. It archives processed
files with a `.migrated` suffix. Those archives are never used as a runtime fallback, so they
cannot restore a registration after logout. Clients skipped during migration register again
when they next open the app. Remove the archived token files after verifying the import.
Restart API and worker processes after both commands finish. A schema-only rollback remains
compatible with the previous release, but the old code does not read database registrations
or object-backed artifacts.

## Remote home disks

Set `REMOTE_DISK_PROVIDER=archil` and `REMOTE_DISK_API_KEY` on the API and worker to back each bot computer's home with an Archil POSIX disk. Leave `REMOTE_DISK_PROVIDER` unset or `none` to keep local or object storage homes.

```env
REMOTE_DISK_PROVIDER=archil
REMOTE_DISK_API_KEY=replace-me
# Optional: defaults to aws-us-east-1.
REMOTE_DISK_REGION=aws-us-east-1
# Optional: unique prefix when multiple deployments share one remote-disk account.
REMOTE_DISK_PREFIX=rakazo
```

On FUSE-capable Linux VM providers (`boat`, `daytona`, `e2b`, `novita`, `boxd`, `instabox`, `cubicle`, `createos`), Rakazo mounts the computer's disk directly at the workspace root during startup using a per-session disk-scoped mount token, skips tar export and import on start and checkpoint, flushes and unmounts cleanly (`archil unmount`) before stopping, and revokes the session token. The `archil` CLI must be pre-installed in the sandbox image or template for in-guest mounts (images without `/dev/fuse` or `archil` fall back automatically to the direct object API); Rakazo never executes an unpinned remote installer at runtime. Switching a computer between supported providers or recovering a failed VM attaches the same disk without copying workspace archives.

Non-FUSE providers (such as `docker`, `railway`, and `digitalocean`) and stopped-computer file reads access the same disk through its direct object API. Existing computers with a saved local or object-storage home copy their files into the new disk once when it is first attached; if a computer is already running with unsaved local files when remote disks are enabled, Rakazo waits until its next checkpoint to populate the disk instead of shadowing live work. Set `HOME_STORAGE=local` to keep homes on local disk even when `REMOTE_DISK_PROVIDER` is configured. Disabling `REMOTE_DISK_PROVIDER` does not copy files back from remote disks automatically; export or migrate homes before switching back.

**Encryption.** Unlike object-storage home archives, files written through a live FUSE mount are stored as readable POSIX files on the remote disk (protected by the disk provider's transport and at-rest encryption, not Rakazo's `ENCRYPTION_KEY`). Only the API and worker hold `REMOTE_DISK_API_KEY`; sandboxes receive only a single-disk mount token revoked on stop. Custom `REMOTE_DISK_ENDPOINT` and `REMOTE_DISK_OBJECT_ENDPOINT` values require `https://` (`http://` is accepted only for loopback addresses).

## Upload size

`MAX_UPLOAD_SIZE_MB` sets the per-file chat attachment and computer file transfer limit
in MiB (1 MiB = 1,048,576 bytes). It defaults to `10` and must be a positive integer.
Set it in `.env` and restart the API, worker, and Docker supervisor (when used). Web, desktop, and mobile use the
limit advertised by the server. If a reverse proxy limits request bodies, allow
room for base64 encoding (about 4/3 of the file size) and the JSON envelope.

Generated videos are downloaded directly from the provider to artifact storage,
with a separate 50 MiB limit. This does not raise the upload or computer transfer limit.

Files sent in direct messages from chat apps download in the background, up to
`MAX_UPLOAD_SIZE_MB`, with retries. The sender is told when a file can't be received.

`MAX_ATTACHMENTS_PER_MESSAGE` sets the chat attachment count per message. It defaults
to `10` and accepts integers from `1` to `100`. Set the same value for the API and
worker, then restart both. Web, desktop, and mobile use the server's advertised
count when both sides support it and fall back to four otherwise. Chat bridges
retain their platform limits, and model image budgets still apply.
