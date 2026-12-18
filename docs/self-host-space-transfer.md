# Moving Spaces between installs

`space-transfer` moves whole Spaces, with their members, from one install's database and object
storage to another's, row for row: ids, history, bots, routines, connections, computers and
stored files all keep working. It is an operator tool for moving a team between installs that
the operators of both control. To move only your own account, use
[Settings → Export data](self-host-backups.md#moving-an-account-between-installs) instead.

Both installs must run the same release. For a real move with stored files, each install
needs its own [object storage](self-host-storage.md#bot-homes-in-object-storage). Configuring a bucket does not
move existing files. On the source, follow the instructions for
[`shared-storage artifacts`](self-host-storage.md#shared-storage-migration) for local artifacts and
[`home-storage migrate`](self-host-storage.md#moving-existing-homes) for local bot homes.
These migrations apply to the whole install, not just the selected Spaces.

The source's `ENCRYPTION_KEY`, `BETTER_AUTH_SECRET` and master keys never leave it. The
destination's keys reach the source's export process, in memory only, so run it only between
installs you operate.

If the destination uses a different meeting provider account, disconnect auto-join calendars
on the source before pausing the Spaces. Wait for cancellations to finish, then reconnect and
select meetings on the destination after the move. The destination cannot cancel reservations
owned by a different provider account.

## How it works

1. `keys` runs on the destination and prints its `ENCRYPTION_KEY` and `ENCRYPTION_MASTER_KEYS`.
2. `export` runs on the source, reads those keys on stdin and writes a bundle to stdout.
   Every value sealed with the source's keys is opened there and sealed again for the
   destination; Space keys are unwrapped with the source's master key (including a key
   manager) and wrapped with the destination's. Content sealed with a Space key is copied as
   it is. The bundle holds no plaintext secret, no unwrapped key and nothing the source's keys
   still protect.
3. `import` runs on the destination, checks the bundle was made for its keys and the same
   database migrations, opens every re-sealed value before writing it, writes everything in one
   transaction, uploads the files, checks every foreign key and then opens a sample. It refuses
   to overwrite a row that already exists.

Keys and the bundle only travel through the pipe, never through arguments, the environment or
a file.

## Run it

Every command runs with the API's configuration and the database owner login, which the
running API does not have. On a Compose install, put this script next to
`docker-compose.images.yml` and `.env` on both hosts. It starts a one-off API container that
gets the owner login and exits when the command ends:

```sh
#!/bin/sh
# space-transfer: run from the directory that holds the Compose file and .env
COMPOSE="${DOCKER:-docker} compose --env-file .env -f ${COMPOSE_FILE:-docker-compose.images.yml}"
DATABASE_MIGRATION_URL="$($COMPOSE run --rm --no-deps -T --entrypoint printenv migrate DATABASE_MIGRATION_URL </dev/null)"
[ -n "$DATABASE_MIGRATION_URL" ] || { echo "No owner login in the Compose file" >&2; exit 1; }
export DATABASE_MIGRATION_URL
exec $COMPOSE run --rm -T --no-deps -w /app/apps/api -e DATABASE_MIGRATION_URL \
  api node dist/cli/space-transfer.js "$@"
```

[Pause the Spaces](self-host.md#pausing-a-space) on the source and wait until `space status`
says no run is active, then take a backup of both databases. The Spaces arrive paused: run
`space resume` on the destination once `verify` passes.
Then, from a machine that can reach both hosts:

```sh
ssh destination 'cd /path/to/rakazo && ./space-transfer keys' \
  | ssh source 'cd /path/to/rakazo && ./space-transfer export <space-id> <space-id>' \
  | ssh destination 'cd /path/to/rakazo && ./space-transfer import --dry-run'
```

The dry run reads the whole bundle, checks every value and file, and writes nothing. Run it
again without `--dry-run` to import. A source checkout uses
`pnpm --filter @rakazo/api space-transfer <command>` instead.

Every Space of an organization that should move must be named together with its default
Space. Members of the moved Spaces and their organizations come with their accounts; a member who owns no organization
among them gets a new personal one on the destination. People who only appear as authors (a
comment by someone who has since left) are copied as an account without a sign-in.

`import` prints row counts, the sample it opened, and a follow-up list. To check again later:

```sh
ssh destination 'cd /path/to/rakazo && ./space-transfer verify <space-id> <space-id>'
```

## Practice run

A rehearsal can read local artifacts, page images and bot homes directly from the source's
data directory. Mount the same volumes as the API. The export encrypts these files for the
practice install without changing the source. It uses the usual home archive limits and exclusions.
Keep local files still for a consistent copy. A read failure stops the export, so discard any
partial bundle. The practice install needs object storage to save files, but
`import --rehearsal --dry-run` can check the bundle without a bucket.

Before the real move, rehearse on real data without pausing anything: `export --rehearsal`
skips the check for working runs and leaves the receipt out, so `delete-source` can never act
on it, and `import` accepts such a bundle only with `--rehearsal`. Import it into a throwaway
install with its own database, keys and bucket (or prefix), never the real destination. It needs
no running API or worker, and should have no computer or integration credentials configured.
The imported Spaces arrive paused and their computers detached, since they hold live
connections and machines. Both commands log how long each table and step takes.

```sh
time (ssh practice 'cd /path/to/rakazo && ./space-transfer keys' \
  | ssh source 'cd /path/to/rakazo && ./space-transfer export <space-id> <space-id> --rehearsal' \
  | ssh practice 'cd /path/to/rakazo && ./space-transfer import --rehearsal')
```

## What moves and what changes

| Moved as it is                                                                            | Translated                                                                                      | Left behind                                                                               |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Every row of the Spaces and their organizations, the members' accounts and personal data  | Secrets, model and messaging credentials, wallets and other values sealed with `ENCRYPTION_KEY` | Sign-in sessions, passkeys, API keys, OAuth clients, devices and push tokens              |
| Encrypted content, vault items, home storage keys and the files themselves                | Space keys, wrapped for the destination's master key                                            | Sign-in tokens from social providers (members keep their passwords; others sign in again) |
| Connections, computers (with their provider references) and routines with their schedules |                                                                                                 | Billing, usage and audit records, invitations, queued deliveries                          |

The follow-up list names what the operator must finish by hand, because it points at the
source's address or keys: messaging app installs and webhooks, bot email addresses, callback
URLs of tasks, routine triggers, public page links, connections whose actor id derives from
`ENCRYPTION_KEY`, calendar connections and cloud agents. It also lists files the source's rows
named but its storage no longer held.

## Delete the source

Once the destination is checked, the `Receipt for delete-source` that `import` printed removes
the moved Spaces' rows and files from the source, along with their pending invites and queued
deliveries. It refuses if any of those rows changed since the export (keep the Spaces paused
until then), or if a row that stays would point at one it removes. It never calls a provider:
connections are not revoked and computers are not deleted, because the destination now uses
them. Export refuses when the source can see the destination's object storage, since deleting
the source's files would then delete the destination's.

```sh
ssh source "cd /path/to/rakazo && ./space-transfer delete-source <space-id> <space-id> --receipt <receipt>"  # preview
ssh source "cd /path/to/rakazo && ./space-transfer delete-source <space-id> <space-id> --receipt <receipt> --confirm"
```

Members' accounts stay on the source, since they may belong to other Spaces there. An
organization whose billing records the source keeps also stays, with its members and settings
but without its Spaces; the follow-up list names it.
