# Moving Spaces between installs

`space-transfer` moves whole Spaces, with their members, from one install's database and object
storage to another's, row for row: ids, history, bots, routines, connections, computers and
stored files all keep working. It is an operator tool for moving a team between installs that
the operators of both control. To move only your own account, use
[Settings → Export data](self-host-backups.md#moving-an-account-between-installs) instead.

Both installs must run the same release, and each must use object storage if the Spaces have
files (run [`shared-storage artifacts`](self-host-storage.md#shared-storage-migration) and
[`home-storage migrate`](self-host-storage.md#moving-existing-homes) on the source first if they still live on disk).
The source's `ENCRYPTION_KEY`, `BETTER_AUTH_SECRET` and master keys never leave it. The
destination's keys reach the source's export process, in memory only, so run it only between
installs you operate.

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
# space-transfer: run from the directory that holds docker-compose.images.yml and .env
set -a; . ./.env; set +a
export DATABASE_MIGRATION_URL="postgres://${POSTGRES_USER:-rakazo}:${POSTGRES_PASSWORD}@postgres:5432/${POSTGRES_DB:-rakazo}"
exec docker compose -f docker-compose.images.yml run --rm -T --no-deps -w /app/apps/api \
  -e DATABASE_MIGRATION_URL api node dist/cli/space-transfer.js "$@"
```

Pause the Spaces on the source (no run may be working), and take a backup of both databases.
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
