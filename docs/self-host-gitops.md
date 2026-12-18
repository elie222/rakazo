# Manage a Kubernetes install from Git

Let Argo CD or Flux install and upgrade Rakazo from a Git repository, instead of running the
phases by hand.

This uses the same single-node k3s example as
[Kubernetes / k3s installation](./self-host-kubernetes.md). Read that guide first: its cluster
requirements, network settings and login gate all apply here. To move an install you made by hand,
see [move an existing install](#move-an-existing-install).

## Set up the repository

Copy the [example](./examples/kubernetes/) into a private repository as `kubernetes/`, then:

```sh
cd kubernetes
cp config.env.example gitops/app/config.env
```

1. Edit `gitops/app/config.env` as the Kubernetes guide describes. `gitops/versions` replaces the
   computer image in it.
2. Set `KUBERNETES_API_CIDR` in `gitops/foundation/kustomization.yaml`.
3. Add the secrets, described next.

| Folder in `gitops/`            | What it holds                                                   |
| ------------------------------ | --------------------------------------------------------------- |
| `versions`                     | every release pin; an upgrade edits only this                   |
| `foundation`, `migrate`, `app` | the three stages, in the order they run                         |
| `argocd`                       | one `Application` that runs the stages as sync waves            |
| `flux`                         | three Flux `Kustomization`s, each waiting for the one before it |

## Secrets

Nothing here creates the `rakazo-secrets` Secret. Generate its values with the script in the
[Kubernetes guide](./self-host-kubernetes.md#prepare-settings-before-starting-anything) and never
commit `secrets.env`. Put an encrypted form in `gitops/foundation`, such as a `SealedSecret`, an
`ExternalSecret` or, with Flux, a SOPS file, and list it under `resources`. It must produce a Secret
named `rakazo-secrets` in the `rakazo` namespace. For SOPS with Flux, also set `spec.decryption` on
the `rakazo-foundation` Kustomization. Argo CD needs a plugin, such as KSOPS, to decrypt SOPS.

Keep a copy of `ENCRYPTION_KEY` outside the cluster and the repository. Changing a Secret does not
restart the Pods that read it: restart the API, worker and web Deployments yourself. Changing
`POSTGRES_PASSWORD` does not change the password of an existing database.

## Install

**Argo CD.** Set `repoURL` in `gitops/argocd/project.yaml` and `gitops/argocd/application.yaml`, then
apply both. The `rakazo` project lets its application create only the kinds and namespaces the
example uses; add your secret manifest's kind to it. The Service next to Traefik in `kube-system`
has an application of its own, whose project allows only a Service there. Anyone who can push to the repository can change what the sync applies, so
limit who can.

**Flux.** Include `gitops/flux/kustomizations.yaml` in what your cluster syncs. It expects a
`GitRepository` named `flux-system`. To limit what it may create, set `serviceAccountName` on the
three Kustomizations to an account allowed only the kinds in `gitops/argocd/project.yaml`, plus your
secret manifest's kind (`Secret` for SOPS), and only a Service in `kube-system`.

When the first sync is healthy, sign in as the owner. Then delete the `../../base/bootstrap` line
from `gitops/app/kustomization.yaml` and commit. Do this before any upgrade: a finished Job cannot
be changed, so the next release would fail to sync while the line is there. Running it again after
you change your sign-in email would also create a second account.

## Upgrade

Back up PostgreSQL, the data volume and `ENCRYPTION_KEY` first
([backup and restore](./self-host-backups.md)). Then edit `gitops/versions/kustomization.yaml` in one
commit:

1. Copy the current app digest to `rakazo-previous-app`, and the current computer image to
   `PREVIOUS`.
2. Set the new app digest and `CURRENT` to the same new release.

"Previous" means the last release that **fully deployed**. If an upgrade fails and you move on to a
newer one, leave the previous entries as they are. The migration Job reads the previous release's
migration list from its image, and holds back changes that release cannot work with, however many
times the sync repeats. The previous computer image stays allowed, so computers can start during the
rollout.

If the migration fails, the app stays on the old release. Follow
[the recovery steps](./self-host-kubernetes.md#change-configuration-and-recover-deliberately) for
the database. Argo CD replaces a failed migration Job when it retries, so save its logs
(`kubectl -n rakazo logs job/rakazo-migrate`) as soon as it fails.

Do not push another release while a migration runs: Flux replaces a changed Job, which stops the
running one.

To go back, copy the newer `CURRENT` computer image into `PREVIOUS`, then set the app digest and
`CURRENT` to the older release. The newer worker can then still start computers until it has
stopped. Do not simply revert the upgrade commit, which drops the newer image from the allowed list.
Going back does not undo migrations, and running an older release's migration Job against a newer
database has not been tested: restore the backup if it fails.

A stopping worker finishes its running turns and jobs first, for up to 50 minutes, and the new
worker starts only after that. The sync shows as progressing until then.

Flux finishes checking one revision before it starts the next. To have a fix replace a failing
release without waiting for the timeout, start `kustomize-controller` with
`--feature-gates=CancelHealthCheckOnNewRevision=true`.

## Move an existing install

Set this up as above, with these differences, before the first sync:

- Reuse the values in your existing `secrets.env`. New values for `ENCRYPTION_KEY` or the database
  passwords make stored data unreadable or stop the app signing in to the database. Sealed Secrets
  takes over the existing Secret only once it is annotated `sealedsecrets.bitnami.com/managed: "true"`.
- Copy your `config.env` and `KUBERNETES_API_CIDR`. In `gitops/versions`, set both app digests to
  the running release and `CURRENT` to its computer image, and leave `PREVIOUS` empty.
- Delete the `../../base/bootstrap` line from `gitops/app/kustomization.yaml`. The existing owner
  account stays, and the finished bootstrap Job cannot be changed to read the new settings.

The volumes, the database and its Pod stay as they are. Flux may fail once while it takes over the
migration Job and succeed on its next attempt. Afterwards, delete what the hand-made install
created and Git no longer manages: the `rakazo-config`, `rakazo-installation` and
`rakazo-migration-state` ConfigMaps, and the `rakazo-bootstrap` Job.

## Change settings

Edit `gitops/app/config.env` and commit. The ConfigMap's name changes with its content, so the API,
worker and web restart with the new values. Each is a single copy that stops before its replacement
starts, so expect a short outage on every change.

## What Git does not manage

- **Data.** The namespaces and volumes are marked to be kept when they leave the repository or the
  application is deleted. Delete them yourself when you mean to.
- **Computers.** The API and worker create these Pods, so the sync tool neither tracks nor prunes
  them. Computers that are already running keep their image and limits until they restart.
- **Settings saved in the app.** These live in PostgreSQL, and the sync tool cannot see a change.
  A default model saved by an admin replaces the one in the environment. Default MCP OAuth clients
  can be saved there too. `COMPUTER_SETTINGS_ENABLED` is off by default; leave it off to keep the
  computer provider in Git.
- **In-app updates.** Leave `RAKAZO_UPDATER_URL` unset. The updater works only with Compose.
