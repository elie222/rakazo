# Self-host sandbox / computer providers

`SANDBOX_PROVIDER` selects where bot computers run. Workspace bots share a Team Computer by
default; Private Computers are optional. See [computer runtime and isolation](./computer-runtime.md)
for the sharing and persistence contract.

Set `COMPUTER_DEFAULT_MODE=dedicated` on the API and worker to give each new bot a Private
Computer when its request does not choose one. An explicit choice still wins, and existing bots
keep their computer. Private Computers count toward `SANDBOX_MAX_COMPUTERS_PER_USER`.

## Quick pick

Use local Docker computers only for personal, single-user installs. For shared or production
instances, choose a remote provider such as [Boat](https://boat.dev) and verify that its isolation
and resource limits meet your needs. Bots on the same Team Computer still share that computer.

| Goal                                                    | Set                                                                                                   | Also need                                                                                                                             |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Local Docker computers                                  | `SANDBOX_PROVIDER=docker`                                                                             | `SANDBOX_SUPERVISOR_TOKEN`, computer image, Docker socket for supervisor                                                              |
| UI only, no computers                                   | `SANDBOX_PROVIDER=none`                                                                               | No provider credential; published-images Compose still requires `SANDBOX_SUPERVISOR_TOKEN`                                            |
| Managed remote desktop                                  | `e2b` / `novita` / `daytona` / `createos` / `boat` / `boxd` / `instabox` / `cubicle` / `digitalocean` | `SANDBOX_SUPERVISOR_TOKEN` (published-images Compose), matching API key (and optional URL knobs for Daytona/CreateOS/Boat)            |
| One pod per computer on your own cluster                | `SANDBOX_PROVIDER=kubernetes`                                                                         | API and worker running in the cluster, a namespace and a Role that can create, read, delete and exec into pods                        |
| One app container per computer on your own Incus server | `SANDBOX_PROVIDER=incus`                                                                              | Incus API address, a client certificate restricted to one project, and a route from the API, worker and web to the computers' network |
| One VM per computer on exe.dev                          | `SANDBOX_PROVIDER=exe`                                                                                | A tag-scoped exe.dev API token or SSH private key                                                                                     |
| One VM per computer on an Apple silicon Mac             | `SANDBOX_PROVIDER=local-vm`                                                                           | macOS 26 or newer and Apple's `container` runtime with its system service started                                                     |

Published-images [Compose](../infra/compose/docker-compose.images.yml) defaults to **`docker`**.
It always starts the supervisor and requires `SANDBOX_SUPERVISOR_TOKEN`, including for `none`
and remote providers. This stack credential does not replace a remote provider's API key.

## Settings configuration

Set `COMPUTER_SETTINGS_ENABLED=true` on the API to turn this on. Admins can then choose
**Admin → Server defaults → Bot computers** and save a supported provider's fields.
The API supplies the provider's field descriptors and validates values server-side. Credentials are encrypted in the secret store and
never returned; a blank secret field keeps its saved value for the same provider and destination.
Changing a URL requires credentials again. **Default** uses `SANDBOX_PROVIDER`.
Docker, Kubernetes, Incus, exe.dev, desktop, fake, and none remain environment-only. Settings overrides are disabled
for desktop and fake deployments.

The account form under **Settings → Computers → Cloud computer → Provider** offers only providers that declare support for account-owned computers.
Team Computers follow their owner's account choice; Private Computers use the deployment choice. See [Wuying setup](./wuying-computers.md) for that adapter's fields and requirements.

A computer on an account's own provider connection is billed by that provider to the account.
Its running time is still recorded, but it costs nothing against the organization's computer
allowance.

### Signing in instead of pasting keys

A provider can offer OAuth sign-in for accounts. Once the deployment registers an app with that
provider, the account form shows **Sign in to <provider>** in place of the key fields. Rakazo
keeps the tokens encrypted, refreshes them once across all processes, and ends the sign-in at the
provider when the account switches away from it.

Boat supports this. Register an app with the redirect URI `<WEB_ORIGIN>/computers/sign-in/callback`
(`boat app create "<name>" --redirect-uri <that URI>`), then set `BOAT_OAUTH_CLIENT_ID` and
`BOAT_OAUTH_CLIENT_SECRET` on the API and worker. Rakazo asks only for the scopes it uses, and may
delete only sandboxes it created.

## Choosing a provider

The Electron desktop app is a client of the same API. Docker remains the default. For an app-managed local instance, the local operator can choose **Use this Mac** (macOS) or **Use this computer** (Windows/Linux). After native confirmation, an authenticated bridge sends commands from the Docker backend to Electron, where they run under your OS account. **Computer Access…** in the app menu changes the choice; **Revoke Local Computer Access** immediately disconnects active operations and revokes the saved permission. Local execution requires the desktop app to remain running. Connecting to an existing remote instance does not grant it access to your computer. Browser and mobile clients use the deployment’s configured computer; they do not expose their own host. `SANDBOX_PROVIDER=desktop` is a separate, development-only configuration for backends running directly on the intended host.

Native file reads and workspace exports are limited to 8 MiB per file. A larger workspace file fails the checkpoint and preserves the previous saved workspace; local files remain on the computer. Writes are bounded by the 12 MiB encoded request limit.

- **Published images** (`docker-compose.images.yml`) default to `SANDBOX_PROVIDER=docker` with a
  local supervisor and published `ghcr.io/elie222/rakazo/computer` image. No E2B account required.
  Optional: set `e2b`, `novita`, `daytona`, `createos`, `boat`, or `digitalocean` plus the matching API key for remote computers.
- **Docker** is the quick-start default for published images and for a source checkout / full local
  Compose stack. Workspace bots share a persistent Team Computer by default; Private computers are
  optional. Keep the supervisor private, as the included Compose files do.
- **E2B** runs bot computers away from the Rakazo host and is a good choice for public or multi-user
  production deployments. Rakazo checkpoints the portable workspace and browser-profile directory to
  `DATA_DIR`; the E2B disk is a runtime cache, not the durable source of truth.
- **Daytona** provides the same remote-computer contract through Daytona sandboxes. Configure
  `DAYTONA_API_KEY` and optionally `DAYTONA_TARGET` / `DAYTONA_SNAPSHOT`.
- **CreateOS** provides the same remote-computer contract through CreateOS desktop sandboxes.
  Configure `CREATEOS_SANDBOX_API_KEY` and optionally `CREATEOS_SANDBOX_BASE_URL`,
  `CREATEOS_SANDBOX_SHAPE`, or `CREATEOS_SANDBOX_ROOTFS`. Rakazo defaults to
  `https://api.sb.createos.sh`, `s-2vcpu-2gb`, and `desktop:1`.
- **Boat** provides a managed Linux desktop through `BOAT_API_KEY` and optionally
  `BOAT_API_URL`. Rakazo always creates or resumes sandboxes with `noEnv: true`, keeps the portable
  workspace under `/home/user/rakazo-home`, and refreshes a two-hour TTL. Boat uses the shared Linux
  desktop runtime and protected port routes for concurrent bot desktops. Each bot has its own
  persistent Chrome profile; logins are not shared between bots.
- **Local computer access** in the app-managed Electron instance runs commands on Windows, macOS,
  or Linux through the native bridge. Bots can read/change local files and launch installed apps
  through OS commands, subject to your account and OS permissions. Portable file tools and
  checkpoints remain scoped to bot workspaces; use commands for other local folders. On macOS and
  Windows, the owner's own chats also get the paired-computer screen tools through the same bridge,
  with the same per-app approval; routines and other people's messages do not. Permission is
  remembered locally and can be revoked from the app menu. Only enable this for a trusted personal instance: every bot on that instance can use
  your account’s permissions.
- **Desktop provider** (`SANDBOX_PROVIDER=desktop`) runs commands directly on the API/worker host,
  with only a minimal shell environment (no server secrets). The API and worker refuse it unless
  `NODE_ENV` is `development` or `test`, so a production server never runs bot commands on itself.
  Setting this inside a container does not grant access to the physical computer. Docker deployments
  use the authenticated native bridge when local computer access is selected; they never silently
  fall back to executing on the backend host.
- **Fake** is only an emulator for verification.
- **None** boots the product without a computer host (fallback when Docker/supervisor is not
  configured, or when a remote provider is selected without its API key).

## `docker` (in-stack supervisor)

Compose starts a **sandbox supervisor** (from the app image) on the internal
network (port `7091` in published-images). It creates sibling **computer**
containers from `RAKAZO_COMPUTER_IMAGE` + `RAKAZO_COMPUTER_IMAGE_TAG`.

Requirements:

- Non-empty `SANDBOX_SUPERVISOR_TOKEN` (distinct from auth / screen / encryption secrets)
- Reachable computer image (GHCR default or your mirror; on arm64 pin multi-arch tags for both app and computer)
- Docker Engine available to the supervisor (socket mount on the Compose path)

Verify:

```bash
curl -fsS http://127.0.0.1:3100/internal/health
# expect sandbox: docker
```

Missing supervisor token is a **setup failure**: do not treat `sandbox: "none"` as success for this path.

Signup and local Docker computers work **without** an E2B (or other remote) account.

Resource ceilings, network isolation and shared folders for these computers are covered in
[Docker computers](./self-host-docker-computers.md).

### Bot browser

The computer image picks its browser with the `BROWSER` build argument. The default, `auto`,
installs Google Chrome on amd64 and Chromium on other platforms, because Google publishes Chrome
for amd64 only. To choose one, build the image with `BROWSER=chromium`, `BROWSER=chrome` or
`BROWSER=brave` and point Compose at it:

```bash
docker build --build-arg BROWSER=brave -t rakazo-computer-brave infra/sandboxes/computer
```

```env
RAKAZO_COMPUTER_IMAGE=rakazo-computer-brave
RAKAZO_COMPUTER_IMAGE_TAG=latest
```

The image holds one browser, and `rakazo-browser` launches whichever is installed. A locally built
image is not on a registry, so start the stack with `bash install-images.sh --pull-never` after
pulling the other images once. Brave's Rewards, Wallet, Leo, VPN and News are disabled by managed
policy.

Space owners can select [Camouwolf](https://github.com/CamouBrowser/camouwolf) under
**Computer browser** on supported managed Linux computers, including Docker and Boat.
**Default** uses the browser already installed. The choice takes effect on the next computer
start. Each browser keeps separate sign-ins.

Only computers in opted-in spaces download Camouwolf. The installer runs as the computer user
and caches the browser under `/var/tmp`, outside workspace backups. Changing back to Default
keeps the cache. Interrupted downloads resume on the same disk. Hosts that delete the guest
on stop must finish setup in one start (up to three minutes). A replacement machine, an
empty cache or an updated recipe needs a new download.
The installer requires Linux amd64 or arm64, Python 3, an executable cache directory, access
to GitHub releases with HTTP range support and access to PyPI. It uses system fonts.
Camouwolf is experimental. Security updates require updating the pinned recipe, and websites
may still ask for verification or block access.

Chrome is installed from Google's apt repository (stable channel), and Google's signing key is
checked by fingerprint. `BROWSER=chrome` fails on platforms other than amd64; `auto` uses Chromium
there. Chrome can sign in to a Google account at the browser level and sync. Debian's Chromium has
no Google API keys, so a Chromium-only policy turns its browser sign-in off: signing in to Google
on a page still works and survives a restart. Chrome identifies itself as Google Chrome and ships the
Widevine module that some sites expect, where Debian's Chromium reports a plain Chromium brand and
has no Widevine. Some payment and sign-in risk checks may count that profile against the device.

Browser identity is only one input to bot-check challenges; the host's IP reputation usually
matters more.

## `kubernetes`

For a staged single-node installation with storage, scoped permissions and network policies,
see [Kubernetes / k3s installation](./self-host-kubernetes.md) ([한국어](./ko-KR/self-host-kubernetes.md)).

Each computer is one pod in a namespace you choose, created from the published computer image.
The API and worker talk to the Kubernetes API with their own service account (or the kubeconfig in
`KUBECONFIG`), so they normally run in the same cluster. No supervisor or Docker socket is involved.

| Variable                                             | Default                                | Notes                                                                 |
| ---------------------------------------------------- | -------------------------------------- | --------------------------------------------------------------------- |
| `KUBERNETES_SANDBOX_NAMESPACE`                       | `rakazo-sandboxes`                     | Namespace for computer pods; it must exist                            |
| `KUBERNETES_SANDBOX_COMPUTER_IMAGE`                  | `ghcr.io/elie222/rakazo/computer:edge` | Pin a digest in production                                            |
| `KUBERNETES_SANDBOX_RUNTIME_CLASS_NAME`              | unset                                  | For example `kata` or `gvisor` for a VM or user-space kernel boundary |
| `KUBERNETES_SANDBOX_CPU_LIMIT` / `_MEMORY_LIMIT`     | unset                                  | Container limits, such as `2` and `4Gi`                               |
| `KUBERNETES_SANDBOX_EPHEMERAL_STORAGE_LIMIT`         | unset                                  | Files a pod may write, such as `8Gi`; see below                       |
| `KUBERNETES_SANDBOX_POD_LABELS` / `_POD_ANNOTATIONS` | unset                                  | JSON objects of strings, merged into every pod                        |
| `KUBERNETES_SANDBOX_READY_TIMEOUT_MS`                | `120000`                               | How long a new pod has to become ready                                |
| `KUBERNETES_SANDBOX_NETWORK_CHECK`                   | unset                                  | `host:allowed port:blocked port`; see below                           |

Each pod runs the image's own user (uid 1000; a custom image must name a non-root user by number)
with no service account token and no service links,
with all Linux capabilities dropped, privilege escalation off and the runtime's default seccomp
profile, like a Docker computer (these apply to newly created pods; a pod that was already running
keeps its old spec until it is stopped and recreated),
and is labelled `app.kubernetes.io/name=rakazo-computer` and `rakazo-bot-id=<bot id>`. Commands,
file transfers and workspace save and restore go through `pods/exec`; save and restore stream the
home as one tar archive. Screens use the image's desktop gateway on the pod IP, so the API, the
worker and the web screen proxy must be able to reach pods in that namespace on port `6080` and the
display ports from `6100` upward. Pods are ephemeral: the
saved workspace is the persistence boundary, as with the remote providers. Kubernetes computers do
not bill while running, so `COMPUTER_MAX_ACTIVE_MS` does not apply to them;
`COMPUTER_MAX_ACTIVE_UNBILLED_MS` caps them when set.

Kubernetes evicts a pod that writes more than its storage limit, and files changed since the last
save are lost. The home, temporary files and caches all count, except a mounted home. Rakazo warns
the bot at 85% of the limit and you at 90%, whether the limit comes from this setting or from the
namespace's `LimitRange`.

Some network plugins apply a pod's network policies a moment after it starts. Until then the pod can
reach what they block, such as a cloud's metadata address, and a connection it opens can outlast that
moment. With `KUBERNETES_SANDBOX_NETWORK_CHECK` set, a computer runs nothing, not even a program saved in
its home, until its policies let it reach the first port of that host and not the second. If that takes a
minute, the computer does not start. Name a service that always answers on both ports, and whose own pods
no network policy selects: some plugins close such a port before the new pod's policies apply. The cluster's
DNS often fits: `kube-dns.kube-system.svc.cluster.local:53:9153`. The computer image must be from a release
that has this setting; older images ignore it.

When a node stops answering, Kubernetes removes its computers one minute after marking the node lost.
The next start uses another node and the last saved files. A computer with a mounted home waits for its
node instead: if the node is gone for good, first make sure it is powered off, then run
`kubectl delete node <name>`.

### Mounted home (optional)

A bot can finish its reply while its computer is still saving a large workspace. Without a
mounted home, saving copies files back to the server and may pause browsers. More CPU can make
that copy faster, but it does not remove the copy or its exclusive save period.

If the computer writes directly to the server's workspace directory, those files are already
saved. This is a **mounted home**: only `DATA_DIR/homes/<home key>` is mounted at `/home/rakazo`.
Run checkpoints record a revision without exporting files or changing the computer to
`suspending`, so they do not interrupt its screen. An intentional stop or idle shutdown still
closes the screen. A stop closes the browsers and waits for the pod to finish, so a new pod
never writes to the same home at the same time.

This option applies to the local home store. With `OBJECT_STORAGE_BUCKET` configured, Rakazo
ignores the home claim and continues copying workspaces. A mounted home retains the latest files;
it is not an immutable snapshot or a backup. Keep encrypted, off-host backups of the data volume.

#### Start with one shared claim

The simplest layout puts the API, worker and computer pods in the same namespace. The API and
worker mount the data claim at `DATA_DIR`; computers mount only their own subdirectory from that
same claim. A new empty claim with the same name is **not** the same storage.

For example, if the application namespace is `rakazo`, its data claim is `data`, and API pods
have label `app=rakazo-api`, configure both API and worker with:

```env
SANDBOX_PROVIDER=kubernetes
KUBERNETES_SANDBOX_NAMESPACE=rakazo
KUBERNETES_SANDBOX_HOME_CLAIM=data
KUBERNETES_SANDBOX_HOME_COLOCATE_NAMESPACE=rakazo
KUBERNETES_SANDBOX_HOME_COLOCATE_LABELS={"app":"rakazo-api"}
```

Use your deployment's actual namespace, claim and API label. Move the computer Role and
RoleBinding below to that namespace too; keep permissions scoped to the computer manager.
If application and computer pods share a namespace, distinguish them by pod labels in network
and admission policies. The computer pods carry `app.kubernetes.io/name=rakazo-computer`.

The two `HOME_COLOCATE` settings are required. They keep computers on a node with the selected
application pods. A ReadWriteOnce volume can be used by multiple pods on the same node; it does
not mean one pod only. A ReadWriteOncePod claim is unsuitable for this shared layout. See
[Kubernetes volume access modes](https://kubernetes.io/docs/concepts/storage/persistent-volumes/#access-modes).
The directory must be writable by the computer image's uid/gid 1000. Rakazo sets `fsGroup: 1000`
and mounts the exact `homes/<home key>` subpath, not the whole data directory.

#### Keeping a separate computer namespace on k3s

A pod cannot mount another namespace's claim. If computers must remain in `rakazo-sandboxes`,
that namespace needs a claim exposing the **same underlying directory**, not a separately
provisioned disk. This requires storage-specific administration.

For a single-node k3s installation using a local directory, an administrator can create a static
local PV and bind it to a claim in the computer namespace. Its `local.path` must be the existing
application data directory, and its node affinity must identify the node that owns that directory.
Keep the API/worker's existing volume and data intact. Use `Retain` on both PV references before
making the second reference, so removing a claim cannot trigger deletion of the shared directory.
Configure `HOME_CLAIM` with the computer-namespace claim, while `HOME_COLOCATE_NAMESPACE` and
`HOME_COLOCATE_LABELS` continue to identify the application pods.

This is two references to one directory, not two copies, extra capacity, or failover. Kubernetes
does not coordinate their deletion as a pair. Record that relationship in your operations notes
and never clean up the directory through either reference while the other still uses it. Do not
apply this technique to a CSI volume by duplicating its volume handle; use the storage provider's
supported sharing arrangement instead. See [local volume requirements](https://kubernetes.io/docs/concepts/storage/volumes/#local).

Preserve the sandbox boundary when allowing the new volume. Admission should allow only the
named home PVC, mounted at `/home/rakazo`, with a `subPath` exactly equal to
`homes/` plus the pod's validated `rakazo-bot-id` label. Reject parent paths, a mount of the entire
claim, other home keys, host paths, injected credentials, and privileged containers. Keep the
service-account token disabled. These restrictions constrain the pods created by the trusted
computer manager; they do not make that manager an untrusted tenant. Validate admission using
server-side dry runs before replacing live pods.

#### Move existing computers without losing their files

1. Wait for bot jobs and manual computer sessions to finish. Stop each computer through Rakazo
   and confirm its save succeeds. Do not delete an unmounted pod first: its newest files may
   exist only inside that pod.
2. Back up the data volume, including `homes` and `home-revisions`, and record checksums of
   representative large files. Ensure the intended claim exposes that saved directory.
3. Apply the mounted-home settings to both API and worker, along with the storage, placement,
   access and admission policies for your namespace layout. Existing unmounted pods keep the
   old copy behavior until they are stopped and recreated.
4. Start one computer. Inspect its pod's volumes and mounts: the correct claim must appear at
   `/home/rakazo` with that computer's `homes/<home key>` subpath. A successful boot alone does
   not prove the home is mounted.
5. Compare the saved file checksums. Write a small test file in the computer, stop and start it
   through Rakazo, then verify that file again. Confirm that finishing a bot task no longer
   disconnects the screen during its workspace checkpoint before moving the remaining computers.

For rollback, stop computers cleanly before removing mounts or changing the storage mapping.
Retain the shared directory and the backup. Removing the environment variable alone does not
unmount an existing pod; Rakazo still detects its mounted home to avoid copying over live files.
A replacement unmounted pod restores from the saved server directory.

#### When a computer still feels slow

Start with the operation that is waiting, rather than increasing every limit. A reasonable
starting point for a browser computer is 2 CPU and 4Gi memory, adjusted to its workload. Budget
for all concurrent computers **plus** the API, worker, database and the node's other workloads.
Keep spare disk capacity for browser profiles, uploads and backups.

| What you observe                                 | What to check next                                                                                                                              |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `Computer is busy` as a task finishes            | Inspect the real pod mount; an old unmounted pod still exports its home. Also check for an active boot, recovery or another computer operation. |
| Container restarts or `OOMKilled`                | Check pod events and memory usage. Increase the affected container's memory only after confirming memory pressure.                              |
| CPU stays at its limit                           | Compare usage and CPU throttling with the configured limit; increasing that limit may help.                                                     |
| A new pod stays `Pending`                        | Describe the pod: inspect quota, available resources, claim binding and affinity. A local disk cannot follow the pod to another node.           |
| Screen reconnects but the computer stays running | Check the screen-proxy/WebSocket path and authorization separately from disk persistence.                                                       |

Use `kubectl top pods -n <namespace>` for current CPU/memory and
`kubectl describe pod -n <namespace> <computer-pod>` for scheduling and restart evidence.
Repeat a small task and a large-file task separately, measuring startup, file operations and
checkpoint time. A quick first reply does not mean the file operation or save has completed.

The API and worker service account needs this in the computer namespace:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: rakazo-computers
  namespace: rakazo-sandboxes
rules:
  - apiGroups: [""]
    resources: ["pods"]
    verbs: ["create", "get", "delete"]
  - apiGroups: [""]
    resources: ["pods/exec"]
    verbs: ["create", "get"]
```

Bind it to the service account the API and worker run as with a `RoleBinding`. A NetworkPolicy
that admits only the API, worker and web pods to the computer pods, and denies their egress to
private ranges, is recommended.

## `incus`

Each computer is an [Incus](https://linuxcontainers.org/incus/) application container started
from the published computer image through Incus's OCI support (Incus 6.11 or newer; the start
command's uid needs the `oci.uid` and `oci.gid` keys). The API and
worker call the Incus REST API with a client certificate; no supervisor or Docker socket is
involved.

| Variable                                                       | Default                                | Notes                                                                                                                    |
| -------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `INCUS_SANDBOX_URL`                                            | none                                   | The Incus API, such as `https://incus.example.test:8443`                                                                 |
| `INCUS_SANDBOX_CLIENT_CERT` / `_CLIENT_KEY`                    | none                                   | PEM client certificate and key; `\n` escapes are accepted. API and worker only                                           |
| `INCUS_SANDBOX_SERVER_CERT`                                    | unset                                  | The server's own certificate (`incus info` shows it), trusted exactly. Unset uses the system CAs and the URL's host name |
| `INCUS_SANDBOX_PROJECT`                                        | `default`                              | Use a project of its own, below                                                                                          |
| `INCUS_SANDBOX_COMPUTER_IMAGE`                                 | `ghcr.io/elie222/rakazo/computer:edge` | Pin a release tag or digest in production                                                                                |
| `INCUS_SANDBOX_CPU_LIMIT` / `_MEMORY_LIMIT` / `_PROCESS_LIMIT` | `2` / `2GiB` / `2048`                  | Incus `limits.cpu`, `limits.memory` and `limits.processes` of each computer                                              |

Computers without the URL, certificate or key fall back to `none`.

Each instance is unprivileged, without nesting, with an isolated id map (its own range of host
uids) and the limits above, all set on the instance so a profile cannot loosen them. The image's
own start command and every command run as uid 1000, set on the instance and on each exec rather
than taken from the image's user, with no privilege
escalation, the same boundary as a Docker computer, so a custom image must keep that command.

Each start creates a new instance named `rakazo-<uuid>` and labelled `user.rakazo-bot-id=<bot id>`;
one carrying another bot's id is never reused or deleted. Instances are ephemeral: Incus deletes
one when it stops, and the saved workspace is the persistence boundary, copied in when a computer
starts and saved back when it stops, as on Kubernetes. Only cache paths and the screen size are set
in the instance environment. Incus computers do not bill while running, so
`COMPUTER_MAX_ACTIVE_UNBILLED_MS` caps them when set.
The first computer downloads the image into the project, which can take a few minutes.

The instance's root disk and network come from the project's default profile. Screens use the
image's desktop gateway on the instance address, so the API, the worker and the web screen proxy
must reach that network on port `6100`, for example by running them on the Incus host or in an
instance on a network the host routes to the computers.

### Restricted project and certificate

Give Rakazo a project and a client certificate that can reach nothing else. A restricted
certificate cannot change its project's restrictions or limits. On the Incus host:

```bash
incus network create rakazo0
incus network acl create rakazo-computers
# Public internet only: no host, LAN, link-local, multicast or cloud-metadata addresses.
incus network acl rule add rakazo-computers egress action=reject \
  destination=0.0.0.0/8,10.0.0.0/8,100.64.0.0/10,127.0.0.0/8,169.254.0.0/16,172.16.0.0/12,192.0.0.0/24,192.168.0.0/16,198.18.0.0/15,224.0.0.0/3
incus network acl rule add rakazo-computers egress action=reject protocol=tcp \
  destination=::1/128,fc00::/7,fe80::/10,ff00::/8
incus network acl rule add rakazo-computers egress action=reject protocol=udp \
  destination=::1/128,fc00::/7,fe80::/10,ff00::/8
incus network acl rule add rakazo-computers egress action=reject protocol=icmp6 icmp_type=128 \
  destination=::1/128,fc00::/7,fe80::/10
# Screens, from the address the API, worker and web connect from.
incus network acl rule add rakazo-computers ingress action=allow protocol=tcp \
  source=<rakazo-server-address> destination_port=6100

incus project create rakazo -c features.images=true -c features.profiles=true \
  -c restricted=true -c restricted.networks.access=rakazo0 \
  -c restricted.images.servers=ghcr.io
incus profile device add default root disk path=/ pool=default --project rakazo
incus profile device add default eth0 nic network=rakazo0 --project rakazo \
  security.acls=rakazo-computers security.acls.default.egress.action=allow \
  security.ipv4_filtering=true security.ipv6_filtering=true

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:secp384r1 -nodes -days 3650 \
  -subj /CN=rakazo -keyout rakazo.key -out rakazo.crt
incus config trust add-certificate rakazo.crt --restricted --projects rakazo
```

The ACL sits on each computer's network device, so it also keeps computers from reaching each
other and other instances on the bridge; it needs the `nftables` firewall driver. Connections to a
computer are refused except to the screen port. IPv6 neighbour discovery keeps working because only
echo requests are refused among ICMPv6 messages to private addresses; DHCP and DNS from the bridge are
allowed by Incus before any ACL rule. The IP filtering options stop
a computer from spoofing addresses or sending router advertisements to the host. Set
`INCUS_SANDBOX_PROJECT=rakazo` and the certificate and key from `rakazo.crt` and `rakazo.key`.

## `exe`

Each computer is an [exe.dev](https://exe.dev) VM booted from the published computer image. The
API and worker use exe.dev's [HTTPS API](https://exe.dev/docs/https-api), through its SDK, to
create and delete VMs and to run commands in them; screens go through exe.dev's HTTPS proxy, which
lets in only requests carrying a token for that VM. No supervisor, Docker socket or open port on
the Rakazo host is involved, so Rakazo itself can run anywhere that reaches `exe.dev` and
`*.exe.xyz` over HTTPS.

| Variable                     | Default                                | Notes                                                                                                                |
| ---------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `EXE_SANDBOX_KEY`            | none                                   | An exe.dev API token, or an unencrypted SSH private key on the account; see [the key](#the-key). API and worker only |
| `EXE_SANDBOX_TAG`            | none                                   | Optional: a tag to give every computer VM                                                                            |
| `EXE_SANDBOX_COMPUTER_IMAGE` | `ghcr.io/elie222/rakazo/computer:edge` | Pin a release tag or digest that starts the desktop as uid 1000                                                      |
| `EXE_SANDBOX_CPUS`           | exe.dev's default                      | CPUs of each VM                                                                                                      |
| `EXE_SANDBOX_MEMORY`         | exe.dev's default                      | Memory of each VM, such as `8GB`                                                                                     |

Computers without the key fall back to `none`.

Each start creates a standalone VM (`new --sandbox`) named `rakazo-<16 hex digits>` with the
comment `rakazo computer for bot <bot id>`; Rakazo never reuses or deletes a VM with another name,
another bot's comment or, when `EXE_SANDBOX_TAG` is set, without that tag. The computer image
must start its desktop as uid 1000 even when the VM starts its entrypoint as root. Rakazo runs
bot commands as uid 1000 with no privilege escalation. VMs are deleted when their computer stops:
the saved workspace is the
persistence boundary, copied in when a computer starts and saved back when it stops, as on Incus.
Standalone VMs accrue charges while running, so `COMPUTER_MAX_ACTIVE_MS` applies to them as to
the other hosted providers. The first start pulls the image, which takes a minute or two.

Each VM is isolated from the account's other VMs and reaches the internet. Integrations attached
to the computers' tag or to all VMs reach them too, and new exe.dev accounts attach the `llm`
integration to all VMs, so a bot could spend the account's model allowance from its computer;
attach integrations to other tags to keep them away.

### The key

Give Rakazo a key limited to the commands it runs and to VMs with one tag. exe.dev puts a
tag-limited key's tag on every VM it creates, so such a key reaches only Rakazo's computers and
none of the account's other VMs or settings, and `EXE_SANDBOX_TAG` can stay unset. Standalone VMs
need a plan that includes them.

An API token is one line, which suits a `.env` file. On a computer signed in to exe.dev:

```bash
ssh exe.dev 'ssh-key generate-api-key --label=rakazo --tag=rakazo --exp=1y --cmds="new,ls,ssh,rm,ssh-key generate-api-key"'
```

Set `EXE_SANDBOX_KEY` to the `exe1.` token it prints. With a token, Rakazo asks exe.dev for each
VM's screen token (`ssh-key generate-api-key --vm`), which lasts a day.

An SSH key needs no extra command: Rakazo signs short-lived API tokens and the VMs' screen tokens
with it.

```bash
ssh-keygen -t ed25519 -N "" -C rakazo -f rakazo-exe
ssh exe.dev ssh-key add --tag=rakazo --cmds=new,ls,ssh,rm < rakazo-exe.pub
```

Set `EXE_SANDBOX_KEY` to the contents of `rakazo-exe`, as they are, with `\n` escapes, or on one
line (`tr -d '\n' < rakazo-exe`).

## `local-vm`

Each computer is one lightweight Linux VM on the Mac running Rakazo, started from the published
computer image by Apple's [`container`](https://github.com/apple/container) runtime
(Virtualization.framework). It needs Apple silicon and macOS 26 or newer, with the `container`
system service started; no Docker, supervisor or socket is involved.

| Variable                  | Default                                | Notes                                        |
| ------------------------- | -------------------------------------- | -------------------------------------------- |
| `LOCAL_VM_CLI`            | `container`                            | Path to the `container` CLI                  |
| `LOCAL_VM_COMPUTER_IMAGE` | `ghcr.io/elie222/rakazo/computer:edge` | Must include `nft`; older images are refused |
| `LOCAL_VM_CPUS`           | `2`                                    | CPUs of each VM                              |
| `LOCAL_VM_MEMORY`         | `2g`                                   | Memory of each VM                            |

Each start creates a VM and a network of its own, both named `rakazo-<uuid>`, labelled
`rakazo.bot-id=<bot id>`; one carrying another bot's id is never reused or removed. The image's
start command and every command run as uid 1000 with no capabilities and no privilege escalation.
As with Incus, VMs are removed when they stop: the saved workspace is copied in when a computer
starts and saved back when it stops. The API, worker and web reach the screen on the VM's address.
When the VMs that are up or starting and the one about to start would need all of the Mac's memory
or more, and another bot's VM is among them, the start is refused: the computer stays as it was and
the run tries again later. The API and the worker each know only their own starts in progress, so
two at the same moment, one in each, can both go ahead.

Before a computer is used, Rakazo loads an nftables firewall into the VM as root and checks it is
in place; if that fails, the VM is removed and the start fails. The firewall allows the public
internet and DNS to the VM's gateway, and rejects everything else to the Mac, the LAN,
link-local and cloud-metadata, CGNAT, multicast and other private addresses (the same list as the
Incus ACL above). Incoming connections are dropped except from the Mac to the screen ports. The
bot's uid 1000 cannot change it.

## `wuying`

Bot computers run on one existing Wuying (无影) cloud computer. An admin can also set this up in
**Settings → Computers** instead of these variables; see [Wuying cloud computers](./wuying-computers.md)
for the full setup. Each computer's home is a folder
under the desktop user's profile (`%USERPROFILE%\rakazo\<home>`), and the desktop's own disk
keeps it between stops, so nothing is copied in or out. Commands run in PowerShell; files,
screenshots and input go through the desktop's MCP gateway. Stopping the last computer on it
powers the desktop off; deleting one removes only its home folder, never the desktop.

| Variable                                            | Notes                                                                                                                                    |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `WUYING_ACCESS_KEY_ID` / `WUYING_ACCESS_KEY_SECRET` | RAM user allowed `ecd:DescribeDesktops`, `ecd:StartDesktops`, `ecd:StopDesktops` and `appstream-center:GetAuthCode`. API and worker only |
| `WUYING_REGION_ID`                                  | Defaults to `cn-hangzhou`                                                                                                                |
| `WUYING_DESKTOP_ID`                                 | The cloud computer, assigned to the end user below                                                                                       |
| `WUYING_END_USER_ID`                                | Screen logins are issued for this user                                                                                                   |
| `WUYING_MCP_URL` / `WUYING_MCP_TOKEN`               | The desktop's MCP gateway and its bearer token                                                                                           |

The web and Electron screen is drawn by the Wuying Web SDK in `/computer-screen/screen.html`, served by
the web app. Mobile rejects the custom screen URL and does not embed this SDK. The
SDK is not committed; fetch the pinned release before building the web app:

```bash
node scripts/wuying-web-sdk.mjs
```

The SDK runs in an opaque-origin sandboxed frame with an in-memory storage shim and a no-op
cookie accessor in both its launcher and nested runtime. A CSP scoped to `/computer-screen/` permits
the vendor hosts, blob workers and WebAssembly compilation. The one-time login code stays
only in the URL fragment, outside HTTP requests and Referer.

All bots, users and spaces configured with this provider, including Private Computers, share
the same Windows desktop and account permissions, including files outside their workspace
folders. Use it only in a trusted deployment.
The gateway bounds each call to one minute, 16 KiB of command output and 1,000 folder entries.
A command allowed longer than a minute runs detached with its output in files under
`%USERPROFILE%\rakazo\.runs`, read back every second and removed when it ends or is cancelled.

## `none`

Runs API/web without provisioning bot computers.

## Remote providers

Set `SANDBOX_PROVIDER` to exactly one of:

| Value          | Credential                                       | Notes                                                                                                                                                                                                                                                     |
| -------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `e2b`          | `E2B_API_KEY`                                    | Hosted sandboxes                                                                                                                                                                                                                                          |
| `novita`       | `NOVITA_API_KEY`                                 | Build the desktop template first; optional `SANDBOX_TEMPLATE`                                                                                                                                                                                             |
| `daytona`      | `DAYTONA_API_KEY`                                | Optional `DAYTONA_TARGET`, `DAYTONA_SNAPSHOT`                                                                                                                                                                                                             |
| `boat`         | `BOAT_API_KEY`                                   | Optional `BOAT_API_URL` (see `.env.example`)                                                                                                                                                                                                              |
| `boxd`         | `BOXD_API_KEY`                                   | Optional `BOXD_ORG` to create computers in a boxd organization                                                                                                                                                                                            |
| `instabox`     | `INSTABOX_API_KEY`                               | Computers start in the key's organization; see [instabox computers](#instabox-computers)                                                                                                                                                                  |
| `cubicle`      | `CUBICLE_API_KEY`                                | A key with write access; computers start in its organization; see [Cubicle computers](#cubicle-computers)                                                                                                                                                 |
| `createos`     | `CREATEOS_SANDBOX_API_KEY`                       | Optional `CREATEOS_SANDBOX_BASE_URL`, `CREATEOS_SANDBOX_SHAPE`, `CREATEOS_SANDBOX_ROOTFS`                                                                                                                                                                 |
| `digitalocean` | `DIGITALOCEAN_TOKEN`                             | DigitalOcean Harness Runtime sandboxes; see [DigitalOcean computers](#digitalocean-computers)                                                                                                                                                             |
| `railway`      | `RAILWAY_API_TOKEN` and `RAILWAY_ENVIRONMENT_ID` | Optional `RAILWAY_SANDBOX_REGION`; `RAILWAY_MAX_WORKSPACE_FILE_BYTES` (default 64 MiB) caps each workspace file Rakazo reads or saves. Railway supplies the environment ID when Rakazo runs there; see the [Railway template](../infra/railway/README.md) |
| `wuying`       | `WUYING_*` (below)                               | One existing Wuying cloud computer (Windows)                                                                                                                                                                                                              |

Remote paths still need a working API/worker; they do not replace Postgres or
the web UI. They require egress to the provider. For air-gapped hosts prefer
`docker` with pre-loaded images, or `none`.

A run starts its computer only when it first uses a computer tool. With idle sleep on,
a computer suspends after `SANDBOX_IDLE_MS` idle. On providers that bill while running,
`COMPUTER_MAX_ACTIVE_MS` limits passive viewing to two hours by default. Set it to
`0` to disable that cap. Active runs, recent desktop input while in control, and
coding agents writing session data can keep working past the cap. A coding agent
waiting at a prompt stops counting as active after `SANDBOX_IDLE_MS`.

Detected background commands get up to two hours from the latest foreground activity.
`COMPUTER_BACKGROUND_WORK_MAX_ACTIVE_MS` sets this window, bounded by a positive
`COMPUTER_MAX_ACTIVE_MS`. Setting the background window to `0` removes the separate
window and leaves the uptime cap in effect. A timed Keep awake selection allows
1, 4, 8 or 24 hours of billed uptime. The organization's usage allowance still applies.

Docker, Kubernetes and Incus computers are capped only when `COMPUTER_MAX_ACTIVE_UNBILLED_MS` is set
(off by default; minimum 60000), with the same exceptions, so an abandoned background command
cannot keep one running for days. Like every cap, it needs idle sleep on: `SANDBOX_IDLE_MS=0`
turns it off too. This-Mac computers are never capped. The next use resumes it.
Asking for takeover restarts the idle timer, and on providers that do not bill while running the run
also holds the computer for 30 minutes after asking, so the user can answer the push on
the same open page.

### Computer run time

Each stretch a computer runs at its provider is a row in `computer_runs`, attributed to the
computer's owner and space. A run starts when the computer becomes ready (boot time is not
counted) and ends when it stops. `endReason` says how: `stopped`, `idle`, `active_limit`,
`replaced` (update, recovery, or reset), `gone` (the provider had already stopped or lost
the sandbox), `deleted`, or `reconciled` (the end was never seen; the worker found the
computer no longer running). For `gone` and `reconciled`, `endedAt` is when Rakazo
noticed, so the true end may be earlier. The worker also opens the run of a running
computer whose start was not recorded. An open run whose computer still reads as running
is a computer that may be left on. Deleting a user or space keeps their runs with
`userId` and `spaceId` cleared. This-Mac computers are not recorded.

The table has row-level security, so query it as the database owner. Timestamps are UTC.
Run hours per user over the last 7 days, counting runs still open up to now:

```sql
WITH now_utc AS (SELECT now() AT TIME ZONE 'UTC' AS at)
SELECT r."userId", u.email,
       round(sum(extract(epoch FROM
         coalesce(r."endedAt", n.at) - greatest(r."startedAt", n.at - interval '7 days')
       )) / 3600, 1) AS hours
FROM computer_runs r
CROSS JOIN now_utc n
LEFT JOIN "user" u ON u.id = r."userId"
WHERE coalesce(r."endedAt", n.at) > n.at - interval '7 days'
GROUP BY r."userId", u.email
ORDER BY hours DESC;
```

Runs open longer than 6 hours:

```sql
SELECT r."computerId", r."userId", r."spaceId", r.kind, r."startedAt",
       round(extract(epoch FROM (now() AT TIME ZONE 'UTC') - r."startedAt") / 3600, 1) AS hours_open
FROM computer_runs r
WHERE r."endedAt" IS NULL
  AND r."startedAt" < (now() AT TIME ZONE 'UTC') - interval '6 hours'
ORDER BY r."startedAt";
```

### Linux background-work inspection

The fallback background-work probe and cancellation commands require Bash,
Python 3.7 or newer, and a readable/searchable `/proc` root. Both supplied images
install `python3` explicitly in `infra/sandboxes/computer/Dockerfile` and
`infra/sandboxes/desktop/Dockerfile`. Custom and remote images must provide this
capability. The scanner itself never installs Python.

The scanner reads marker file descriptors regardless of the holder's UID,
including duplicated, inherited, and deleted-but-open markers. Individual
entries that disappear or deny access are skipped because their links cannot
be observed. A failed root traversal, unexpected filesystem error, or missing
Python capability makes inspection unknown. Such failures do not authorize marker
cleanup or cancellation signals from partial scanner output. Cancellation
rechecks each selected PID's marker descriptors before signaling it.

### E2B computer template

E2B computers start from the `rakazo-computer` template: E2B's stock desktop at
2 vCPU and 4 GB instead of its 8 vCPU and 8 GB. Build it once in the E2B team that
owns `E2B_API_KEY`, and again whenever its definition in
`packages/adapters/src/providers/computer/e2b/e2b-template.ts` changes:

```bash
E2B_API_KEY=<deployment key> pnpm sandbox:e2b-template
```

Until it exists, new computers use the stock desktop template. Existing computers keep
the size they were created with until they are replaced.

### Novita computer template

Set `SANDBOX_PROVIDER=novita` and `NOVITA_API_KEY` on both the API and worker.
Build the desktop template once in the account that owns that key:

```bash
NOVITA_API_KEY=<deployment-key> pnpm sandbox:novita-template
```

The `rakazo-computer` template uses Novita's desktop image at 2 vCPU and 4 GB.
The provider requires this template and does not fall back to the larger stock desktop.
To use another desktop template, set `SANDBOX_TEMPLATE` to the same name when building
and on both services. Rebuild when the template definition changes; existing computers
keep their original template and resources.

Computers pause on idle timeout and on stop, preserving files, browser profiles, and
running-process memory. Reconnecting resumes the same computer. Destruction deletes
it without resuming it. Stop retries pause requests and checks the remote state. Command
cancellation and deadlines retry termination; if termination cannot be confirmed, the
adapter attempts to pause the computer and reports that the command may remain suspended.
An unconfirmed command stop also quarantines the computer in the shared database, so
API heartbeats, worker jobs, and restarts cannot silently resume it. Use the existing
Recover or Reset action to replace it from saved work; the paused guest is preserved
until that explicit action. Normal reads and heartbeats do not resume a paused Novita
computer.
An outage can prevent both operations; the configured idle timeout remains the final
auto-pause boundary. This recovery does not delete the saved computer. Paused storage remains subject to Novita's storage billing
and retention terms. This provider uses the shared Linux desktop runtime for screens,
takeover, terminal, and portable workspace transfer.

A missing key disables computers without preventing startup. A present but invalid key,
a missing template, or a quota failure surfaces when a computer starts; an authentication
or network error does not authorize replacing an existing computer.

### Restoring a Boat workspace

When the saved workspace is newer than the Boat snapshot, Rakazo restores the saved files.
A verified, cleanly stopped disk can supply unchanged files after their paths and contents
match. Failed or forced snapshots are skipped in favor of a fresh machine.
Local and object-backed saves transfer as independently compressed parts. The guest
checks a staged copy before swapping it into place. Leave room on the guest for the
compressed parts and the restored files alongside any existing workspace.

After a failed workspace restore, the next start can retry once. If that restore
also fails, the computer stops until its owner uses Recover. Check
`computer.provision_failed` and `computer.restore_command_failed` for the failure
phase and error number. Preserve the saved workspace while investigating.

Use disposable dev sandboxes for temporary checkouts and build output. Files left
on the persistent computer, including runtime archives, can increase restore time.

To test active use across a Boat deadline outside CI, supply a development
`BOAT_API_KEY` and run the command below. It creates a billable disposable
computer, sets a one-minute deadline and verifies that a passive status check
leaves it unchanged. The execution check must renew the deadline and a single
process must survive past the original cutoff. The test removes the guest afterward.

```sh
pnpm exec tsx packages/adapters/src/providers/computer/boat/check-boat-renewal.ts
```

To test full and incremental restore, stop and resume on the same disk, and
verify a new checkpoint outside CI, supply a development
`BOAT_API_KEY` and run the following command. This creates a billable test machine
and deletes it afterward. The test checks that the incremental restore skips the
unchanged random payload. The default run also makes a one-byte edit and reports
both checkpoint archive sizes when Boat supplies the download lengths. These
measure transfers between Boat and the test runner, excluding object storage.
The default run also saves both exports as independently compressed, encrypted
blocks in a temporary local directory. It reports the bytes written for each
revision and restores both from their ordered block lists. This experiment
does not change the hosted storage format or reduce the guest download.
Add `--cold-recovery` to delete the first guest before restoring the latest
encrypted revision to a second billable guest. The test exports that guest's
workspace into an empty checkout, compares the full digest and removes the guest.
Use this option with the default fixture or `--low-space`.

Add `--low-space` to test batched exports with two 32 MiB random files. The test
reports 48 MiB free to the guest archive command and enforces a 48 MiB file
size limit for that command. It checks both files and the small fixtures after
a stop and resume without filling the guest disk. Run this separately from the
other size options.

Add `--large` to generate 80,000 files and a random
payload over 2 GiB on the local disk. Alternatively, use `--above-limit` to restore
an encrypted, compressed local checkpoint with 5 GiB of zeros and 32 MiB of random
data onto a new guest, then verify the payload after stop, resume and export.
Allow at least 20 GiB of local scratch space. The 6 GiB limit applies only to this test.

```sh
pnpm exec tsx packages/adapters/src/providers/computer/boat/check-boat-restore.ts
```

### Check development sandbox templates

With a disposable account's `BOAT_API_KEY`, this paid check creates two small
guests in sequence. It saves a local Python dependency, deletes the source guest,
then checks that a fresh guest can import the dependency with its own bot identity.
It stops and resumes that guest, then verifies the dependency, a file created after
the template, the bot identity and the short idle deadline. It deletes both guests
and confirms removal of the named template. The timings include
startup and the first command. A tiny test dependency does not predict the cost of
setting up a real project.

```sh
pnpm exec tsx packages/adapters/src/providers/computer/boat/check-boat-template.ts
```

### Boat computer snapshot

Boat computers start from a named snapshot, `rakazo-computer-<hash>`, that already has the
desktop tools installed. The hash follows the setup in `packages/adapters/src/providers/computer/boat/boat-sandbox.ts`,
so changing it produces a new name and existing computers keep the one they started from.

No setup is needed: when the snapshot for the current setup is missing, the API or worker
logs `sandbox.base_image` with `outcome: "missing"`, builds it once in the background from a
fresh sandbox with no account environment and no bot data, and deletes the build sandbox.
Until it is ready, new computers install the tools themselves. To build it ahead of the
first computer, in the Boat account that owns `BOAT_API_KEY`:

```bash
BOAT_API_KEY=<deployment key> pnpm sandbox:boat-snapshot
```

### boxd computers

boxd computers are isolated microVMs: no boxd credentials inside, and no route to the
account's other machines. They start from a snapshot, `rakazo-computer-<hash>`, with the
desktop tools and Chrome installed, built the same way as Boat's: once in the background
when missing, from a fresh machine that is deleted afterwards. To build it ahead of the
first computer:

```bash
BOXD_API_KEY=<deployment key> pnpm sandbox:boxd-snapshot
```

The desktop is served on the machine's own public HTTPS address; every screen and terminal
still needs its own token, which the desktop gateway checks. Stopping a computer suspends it
with its memory, so programs it was running continue when it resumes.

### instabox computers

instabox computers start from instabox's own desktop image, which already has Chromium; the
first start installs the rest of the desktop tools in a few seconds. They are created without
the instabox account's vault, so secrets saved on that account never reach a bot's computer.

The desktop is served on the computer's public HTTPS address; every screen and terminal still
needs its own token, which the desktop gateway checks. Stopping a computer suspends it with its
memory. instabox also pauses a computer after 30 idle minutes, later than the default
`SANDBOX_IDLE_MS`, so Rakazo normally stops it first. One key's computers share its account's
limits on requests at once (API calls, and connections to screens and terminals), so a
deployment with many active computers at the same time can see them slow down.

New computers start at the computer size of the space's plan. Standard is instabox's default.
Large and xlarge need an instabox plan that offers that size; otherwise the computer starts at
the size it can have. A stopped computer moves to its plan's size when it next starts, which
restarts it, so its running programs end. A running computer keeps its size.

### Cubicle computers

Cubicle computers are full VMs that start from Cubicle's own desktop image, which already has
Chromium; the first start installs the rest of the desktop tools. No Cubicle environment is
attached to them, so secrets saved in the account never reach a bot's computer. Cubicle keeps
command records for 7 days and command output for 48 hours (readable only with `boxes:exec`);
Rakazo passes command text in environment variables or a temporary file rather than command
arguments.

The desktop is served on the computer's public HTTPS address; every screen and terminal still
needs its own token, which the desktop gateway checks. Stopping a computer pauses it with its
memory and closes that address until the next start, so a screen left open in a browser does not
start it again. Cubicle also pauses a computer after 3 idle hours (commands, file calls and screen
traffic all count as activity), which applies both if Rakazo goes away and when `SANDBOX_IDLE_MS`
is `0` or above 3 hours. On Cubicle's pay-as-you-go plan a computer that stays paused for 14 days
is deleted with its disk; the next start then creates a new one from the last saved workspace.

New computers start at the computer size of the space's plan. Large and xlarge need a Cubicle
plan that offers that size; otherwise the computer starts at the size it can have. A stopped
computer moves to a larger size when it next starts, which restarts it, so its running programs
end. It cannot move to a smaller one, because its disk cannot shrink. A running computer keeps
its size.

### DigitalOcean computers

DigitalOcean computers are Harness Runtime sandboxes with no agent harness, on DigitalOcean's
stock Ubuntu image; the first start installs the desktop tools and Chrome. Every computer of
one size starts from one environment config named `rakazo-computer-…`, which Rakazo creates in
the team on first use and keeps for later computers.

DigitalOcean publishes no address for a sandbox's ports, so the web server reaches each screen
and terminal through DigitalOcean's port tunnel, with the token in `DIGITALOCEAN_TOKEN`. Every
page load and socket of a screen opens a tunnel, and all of them, with every command and file
transfer, count toward the token's API rate limit, so a deployment with many active computers
can see them slow down.

Stopping a computer pauses it with its memory. Rakazo's own idle sleep decides when; the
sandboxes are created with DigitalOcean's idle pause off. New
computers start at 4 vCPUs and 8 GB, or 16 vCPUs and 32 GB on an xlarge plan; DigitalOcean has
no large size, so those start at standard. A command runs for at most 15 minutes.

`DIGITALOCEAN_TOKEN` also turns on Action Gateway integrations and DigitalOcean models, but it
never picks the computer provider: computers stay on `SANDBOX_PROVIDER`. See
[Everything on DigitalOcean](./self-host.md#everything-on-digitalocean).

## Verify a provider change

After changing provider or keys (from the published-images drop directory that
holds `docker-compose.images.yml` and `.env`):

```bash
docker compose --env-file .env -f docker-compose.images.yml up -d
curl -fsS http://127.0.0.1:3100/internal/health
```

Confirm `sandbox` equals the intended provider (`e2b`, `novita`, `daytona`, `boat`, `boxd`, `instabox`, `cubicle`, or `digitalocean`).
HTTP 200 alone does not verify a remote provider: a missing API key falls back to `sandbox: "none"`.
A present but invalid key still reports the selected provider. Open a bot's computer to verify
provisioning and desktop access.

## Browser proxy on Railway computers

Set `RAKAZO_COMPUTER_PROXY` on the API and worker to send the browser on every Railway computer
through an upstream proxy, for example `http://user:pass@proxy.example.com:8080` or
`socks5://user:pass@proxy.example.com:1080`. Chrome cannot send proxy credentials from policy, so
when a computer is prepared Rakazo installs `tinyproxy`, writes its config (credentials included)
to a root-only file, starts it on `127.0.0.1:18080`, and adds a managed Chrome policy that points
the browser there. Loopback stays direct so the bot's page tools still reach the browser.

The credentials are not secret from the people using your bots. Bot commands run as root on the
computer, so a user can ask a bot to read the config, and any program on the computer can send
traffic through the loopback proxy. Set it only when you trust everyone who can use a bot on this
deployment, and give Rakazo its own proxy login with a usage cap so a leak is limited and easy to
revoke.

The setting applies to every bot. It covers the browser only: terminal commands go direct. The
username cannot contain spaces, control characters, `:`, `@`, `"` or `#`, and the password cannot
contain spaces, control characters, `@`, `"` or `#`. Changing or clearing the variable takes effect the next time each computer starts.
