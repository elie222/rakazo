# Rakazo Performance Optimizations & Porting Guide

This document explains every performance optimization implemented across **Waves 1–4** on local `main`, **why** each bottleneck existed, **how** each fix works conceptually, **what pitfalls and security invariants** must be preserved, and **how to port each change** to other versions or forks of Rakazo where file layouts or helper names may differ.

---

## Executive Summary & Measured Results

Before optimizing, we profiled the full stack across sandboxes, web browsing, and the backend service, and evaluated whether rewriting the backend (e.g., in Go or Rust) was warranted.

### Why We Did NOT Rewrite the Backend
- Over **95% of wall-clock latency** in Rakazo comes from **I/O, database round trips, connection-pool contention, and remote sandbox/browser RTTs** — not JavaScript CPU execution.
- The backend spans ~303k non-test LOC across 165 Prisma models, 23 provider families, Better Auth, MCP, and shared oRPC contracts across web, desktop, and mobile.
- Rewriting the backend runtime would introduce months of parity and RLS security risk while still hitting the exact same Postgres, LLM, and sandbox I/O walls.
- Targeted architectural fixes inside the existing TypeScript/Node backend + sandbox/browser layers delivered immediate multi-x speedups while keeping 100% feature and security parity.

### Live Benchmark Summary (Waves 1–4 + Local Docker Host)

| Operation | Boat.dev Original Baseline | Boat.dev Snapshot + Parallel (Waves 1–3) | Boat.dev Clean Standby Pool (Wave 4) | **Local Docker Host (Colima/Linux)** |
| --- | ---: | ---: | ---: | ---: |
| `provision()` (new sandbox) | 1,159 ms | 867 ms | **0 ms** | **248 ms** |
| `prepare()` (desktop + page-browser) | 21,967 ms | 4,263 ms | **0 ms** | **35 ms** |
| **First-command cold start** (`provision + prepare + execute`) | **23,315 ms** | **5,307 ms** | **227 ms** | **309 ms** (**75x faster**) |
| `execute(echo ok)` | 189 ms | 175–180 ms | 227 ms | **26 ms** (**7.3x faster**) |
| `execute(with env)` | 406 ms | 312 ms | 312 ms | **26 ms** (**15.6x faster**) |
| `importWorkspace()` (24 files) | 1,306 ms | 644–809 ms | 644–809 ms | **0 ms** *(bind-mounted home)* |
| `pageBrowser(navigate)` *(cold Chrome + Xvfb)* | 2,905 ms | 3,186 ms | 5,253 ms | **2,065 ms** |
| `pageBrowser(snapshot #1 / #2)` | 683 / 654 ms | 353 / 366 ms | 455 ms | **121 / 92 ms** (**7.1x faster**) |
| **Full end-to-end** *(excl. `importWorkspace`)* | **27,964 ms** | **~9,300 ms** | **5,935 ms** | **2,613 ms** (**10.7x faster**) |
| Live LLM token streaming flush | 250 ms (+ DB write/lock/encrypt) | 40 ms (0 DB queries) | 40 ms (0 DB queries) | **40 ms (0 DB queries)** |

---

## Deployment Options (Choosing the Right Sandbox Mode)

| Option | Best For | Cold Start | Command / Browser Latency | How to Enable |
| --- | --- | ---: | ---: | --- |
| **Option 1: Local Docker** *(Colima / Linux host)* | Fastest overall UX, zero per-minute sandbox billing, single-host or LAN deployments | **~309 ms** | **26 ms** exec, **~92 ms** snapshot | Rebuild image with `pnpm sandbox:build`, run supervisor with `COMPUTER_IMAGE=rakazo/computer:local`, set `SANDBOX_PROVIDER=docker` |
| **Option 2: Boat.dev + Prebuilt Snapshot** *(default cloud)* | Elastic multi-tenant cloud with zero idle standby cost | **~5.3 s** | **180–312 ms** exec, **~353 ms** snapshot | Prebuild snapshot once per release with `BOAT_API_KEY=<key> pnpm sandbox:boat-snapshot`, set `SANDBOX_PROVIDER=boat` |
| **Option 3: Boat.dev + Prebuilt Snapshot + Clean Standby Pool** | Multi-tenant cloud needing instant first-boot (<250 ms) | **~227 ms** | **180–312 ms** exec, **~353 ms** snapshot | Construct `BoatSandboxProvider({ apiKey, standbyPoolSize: 1..4 })`, call `warmStandbyPool()` at startup and `drainStandbyPool()` on shutdown |

---

## Pillar 1: Sandbox Provisioning, Snapshots & Workspace Restore

### 1.1 Prebuilt Base Snapshots + Parallel `prepare()`

- **Reference files:**
  - `packages/adapters/src/providers/computer/boat/boat-sandbox.ts` (`prepare`, `buildComputerSnapshot`, `BOAT_COMPUTER_SETUP`)
  - `packages/adapters/src/providers/computer/boat/build-boat-snapshot.ts`

#### Why it was slow
1. Without a prebuilt saved snapshot matching `BOAT_COMPUTER_SNAPSHOT`, every fresh sandbox ran `apt-get update && apt-get install` for Xvfb, x11vnc, websockify, fonts, and downloaded `agent-browser` (~22 seconds per boot).
2. Even with a ready snapshot, `BoatSandboxProvider.prepare()` ran three remote shell commands **sequentially**:
   1. `configureBoatWorkspaceCommand()`
   2. `PREPARE_LINUX_DESKTOP`
   3. `installPageBrowserCommand()`

#### What we changed and why
1. **Prebuilt the canonical Boat base snapshot** via `BOAT_API_KEY=<key> pnpm sandbox:boat-snapshot` so fresh sandboxes boot directly from a clean snapshot with desktop tooling and `agent-browser` already installed.
2. **Kept `rakazo-page-browser` out of `BOAT_COMPUTER_SETUP` intentionally:** baking `rakazo-page-browser` into the base snapshot would invalidate the deployment's base snapshot on every minor browser-helper tweak. Keeping it in `prepare()` (where `installPageBrowserFilesCommand()` checks `/usr/local/lib/rakazo/page-browser.version` and exits immediately if unchanged) preserves snapshot reuse across releases.
3. **Parallelized `PREPARE_LINUX_DESKTOP` and `installPageBrowserCommand()`** in `prepare()` via `Promise.all`, while keeping `configureBoatWorkspaceCommand()` first:
   - Running `configureBoatWorkspaceCommand()` first preserves fast damaged-VM detection (e.g., broken `systemd-run` or missing `/etc/passwd` user fails on 1 command instead of firing 3).
   - `PREPARE_LINUX_DESKTOP` (system packages, fonts, Chrome policy) and `installPageBrowserCommand()` (`/usr/local/bin/rakazo-page-browser`, `/usr/local/lib/rakazo/page_secrets.py`) touch disjoint paths and safely run concurrently, saving a full remote RTT on every cold worker boot.

#### How to port to another Rakazo version
- Locate your sandbox provider's `prepare()` method and snapshot build script.
- Ensure your deployment pipeline runs `sandbox:boat-snapshot` (or equivalent snapshot builder) whenever `BOAT_COMPUTER_SETUP` changes.
- Keep one cheap health-check/directory setup command first, then `Promise.all` the remaining independent setup commands.
- **Security invariant:** Always build shared base snapshots from a clean VM with `noEnv: true` and **zero** tenant/bot data. Never snapshot a tenant's sandbox into a shared base snapshot.

---

### 1.2 Single-Archive `tar.gz` Workspace Restore & Batched `chmod`

- **Reference files:**
  - `packages/adapters/src/storage/workspace-archive.ts` (`writeWorkspaceArchive`, `readWorkspaceArchive`)
  - `packages/adapters/src/storage/workspace-archive.test.ts`
  - `packages/adapters/src/providers/computer/boat/boat-sandbox.ts` (`importWorkspace`, `extractWorkspaceArchiveChunk`, `uploadFileBatch`, `applyFileModes`)
  - `packages/adapters/src/providers/computer/boat/boat-sandbox.test-support.ts`

#### Why it was slow
- `exportWorkspace()` already streamed a single `.tar.gz` archive out of the sandbox, but `importWorkspace()` still:
  1. Ran `stopBrowsers` and `BOAT_WRITABLE_WORKSPACE_COMMAND` sequentially (2 RTTs).
  2. Uploaded files in tiny batches of **8** via individual `writeFile` API calls.
  3. Ran a separate `chmod 600 a && chmod 600 b ...` shell command **per 8-file batch**, spawning one `chmod` process per file.
- Restoring a 200-file workspace took 225+ sequential/batched API calls and risked tripping Boat's per-IP rate limit.

#### What we changed and why
1. **Parallelized pre-restore prep:** ran `stopBrowsers()` and `BOAT_WRITABLE_WORKSPACE_COMMAND` concurrently via `Promise.all` (they touch disjoint state: running processes vs. file permissions).
2. **Added `writeWorkspaceArchive(files)`** next to `readWorkspaceArchive()` in `workspace-archive.ts`:
   - Packs files into a standard POSIX ustar/pax tar archive with fast level-1 gzip (`gzipSync(..., { level: 1 })`).
   - Uses PAX extended headers (`type = "x"`) for paths >100 UTF-8 bytes or files ≥8 GiB.
   - Encodes exact file permissions (`0o700` for executable, `0o600` otherwise) directly in tar headers, eliminating separate `chmod` calls.
3. **Hybrid threshold in `importWorkspace()` (`ARCHIVE_THRESHOLD = 16`, `ARCHIVE_CHUNK_BYTES = 16 MiB`):**
   - For small restores (`< 16` files), uses parallel `uploadFileBatch()` + a single grouped `applyFileModes()` (`chmod 600 -- <paths>` / `chmod 700 -- <paths>` in chunks of 100). This keeps tiny restores fast and remains 100% compatible with unit tests that mock per-file uploads.
   - For larger restores (`≥ 16` files), packs 16 MiB chunks with `writeWorkspaceArchive()`, uploads each `.tar.gz` in **1 API call** (`writeFile` if ≤5 MiB, else `createUploadUrl` + `PUT` with `deadlineSignal`), and extracts with:
     ```sh
     tar -xzf <archive> -C /home/user/rakazo-home --no-same-owner --no-overwrite-dir
     ```
     followed by `rm -f -- <archive>` in `finally`.

#### How to port to another Rakazo version
- Search for `importWorkspace` in your remote sandbox providers (Boat, Daytona, E2B, Railway, Boxd, etc.).
- Copy `writeWorkspaceArchive()` (pure Node `node:zlib` + `Buffer`, zero external dependencies) and pair it with your existing `normalizeWorkspacePath()`.
- If you have a fake sandbox API in tests that parses `chmod`, update its parser to accept multi-argument `chmod <mode> [--] <path1> <path2> ...`.
- **Security invariants:**
  - Validate every entry path through `normalizeWorkspacePath()` before packing (rejects `..`, leading `/`, NUL bytes).
  - Always extract with `--no-same-owner --no-overwrite-dir` into the workspace root.
  - Always remove the temporary `/tmp/rakazo-workspace-restore-*.tar.gz` archive in `finally`.
  - Never expose object-storage credentials or presigned storage URLs to the sandbox.

---

### 1.3 Opt-in Clean Standby Sandbox Pool & Unified Signed Uploads (Wave 4)

- **Reference files:**
  - `packages/adapters/src/providers/computer/boat/boat-sandbox.ts` (`standbyPoolSize`, `warmStandbyPool`, `claimStandby`, `drainStandbyPool`, `uploadBytesToPath`)
  - `packages/adapters/src/providers/computer/boat/boat-sandbox.test.ts`
  - `packages/adapters/src/computers/computer-workspace.ts` (`checkpointComputerWorkspace`)

#### Why it was slow
- Even with a prebuilt Boat snapshot, a brand-new sandbox still paid ~870 ms for `client.create()` plus ~4.2 s for `prepare()` before the first command could run (~5.1 s total; ~23.3 s before snapshots).
- On workspace checkpointing, `checkpointComputerWorkspace()` ran `lifecycle()` and `deletedTeamBotFolders()` sequentially and removed deleted bot folders one-by-one.
- Signed-URL `PUT` uploads were duplicated between `uploadFile()` and archive restore uploads.

#### What we changed and why
1. **Opt-in clean standby pool (`standbyPoolSize`, default `0`, max `4`):**
   - Disabled by default so deployments pay zero extra standby billing unless explicitly configured.
   - `warmStandbyPool()` creates clean standard-size sandboxes from `BOAT_COMPUTER_SNAPSHOT` with `noEnv: true` and `env: { RAKAZO_SANDBOX: "computer" }` (zero tenant or bot identifiers), records them in `unreferencedMachines` for crash safety, and runs `prepare()` in the background.
   - On a fresh tenant `provision()` for standard size, `claimStandby()` pops a ready standby in **0 ms** (with `this.prepared` already populated, so `prepare()` is also **0 ms**!), immediately triggers background replenishment, and **permanently removes** that sandbox from the pool.
   - Standbys older than 45 minutes (`BOAT_STANDBY_MAX_AGE_MS`) are automatically discarded and deleted.
   - `drainStandbyPool()` permanently deletes all unclaimed standbys on graceful shutdown.
2. **Parallel post-export checkpoint cleanup (`computer-workspace.ts`):**
   - Runs `lifecycle()` and `deletedTeamBotFolders()` concurrently via `Promise.all` and removes excluded team-bot folders concurrently.
3. **Unified signed upload path (`uploadBytesToPath`):**
   - Consolidated `uploadFile()` and archive chunk uploads onto one hardened `uploadBytesToPath()` helper (consistent `SandboxUnresponsiveError`, `deadlineSignal`, `response.body?.cancel()`, and `transferError` handling).

#### How to port to another Rakazo version
- Add an opt-in `standbyPoolSize` option (default `0`) to your cloud sandbox provider, wire `warmStandbyPool()` at server startup and `drainStandbyPool()` on shutdown.
- **Strict security invariant:** A claimed standby is bound to **one** tenant and **never** returned to the pool on stop, error, or destroy. Standbys must never receive tenant/bot env vars, secrets, or files while in the pool.

---

## Pillar 2: Web Browsing & `rakazo-page-browser`

### 2.1 Warm-Screen Caching in `LinuxDesktop.pageBrowser()`

- **Reference files:**
  - `packages/adapters/src/computers/screens/linux-desktop.ts` (`LinuxDesktop.warmScreens`, `ensure`, `pageBrowser`, `stopBrowsers`, `releaseScreen`)

#### Why it was slow
- Docker sandboxes already passed `reuseRecent = true` in the supervisor to skip re-verifying Xvfb/Chrome on warm screens.
- Hosted Linux sandboxes (Boat, Kubernetes, Incus, Daytona, RemoteDesktop) called `await this.ensure(computer, context)` — a full remote `managedDesktopCommand` shell execution — on **every single `browser_navigate`, `browser_snapshot`, `browser_act`, and `purchase_check` call**, adding ~150–300 ms of pure overhead per call.

#### What we changed and why
- Added a 60-second `warmScreens` in-memory cache on `LinuxDesktop`, keyed strictly by:
  ```ts
  `${computer.id}\0${screenSessionKey(context)}\0${context.screenLeaseId ?? ""}`
  ```
- `ensure()` populates the entry on success.
- `pageBrowser()` reuses a valid cached entry directly, skipping `ensure()`.
- **Self-healing fallback:** If `runWithInput()` exits with a failure code other than `2` (refused command), `75` (stale screen lease — never retry), or `124` (timeout), `pageBrowser()` evicts the cache entry, runs `ensure()`, and retries once.
- `stopBrowsers()` and `releaseScreen()` immediately invalidate all matching cache entries.

#### How to port to another Rakazo version
- Find your shared Linux desktop wrapper (`LinuxDesktop` or equivalent) where `pageBrowser()` calls `ensure()`.
- Include `computer.id`, bot/screen session key, **and** `screenLeaseId` in the cache key so neither another bot on a Team Computer nor a revoked lease can ever reuse a cached screen.
- Never retry on exit code `75` (lease lost) or `124` (timeout).

---

### 2.2 Removing Redundant Subprocess Spawns & CDP Overhead in `rakazo-page-browser`

- **Reference file:**
  - `infra/sandboxes/computer/rakazo-page-browser`

#### Why it was slow
Every `rakazo-page-browser` invocation paid multiple avoidable internal overheads:
1. **Double `settle()` in `act()`:** `act()` called `self.settle(...)` and then immediately called `self.snapshot(...)`, which called `self.settle(...)` a **second** time.
2. **Extra `agent-browser` subprocess on every settle:** when quiet, `settle()` spawned a standalone `agent-browser batch [["network", "requests", "--clear"]]` right before `snapshot()` spawned `agent-browser batch [["eval", PAGE_STATE], ["snapshot"]]`.
3. **Unnecessary raw CDP WebSocket on read-only commands:** `run()` opened a raw `CdpClient` WebSocket (`Target.attachToTarget`, `Page.getFrameTree`, `Network.enable`) and ran `save_pdf()` even on `snapshot` and `purchase_check`, which never click or trigger downloads.
4. **Redundant `config.json` atomic rewrite:** `AgentBrowser.__init__` ran `tempfile.mkstemp` + write + `os.replace` on every call even when `config.json` already contained `"{}"`.
5. **Redundant `snapshot -i` in multi-click `purchase_check()`:** called `self.control(ref)` (`agent-browser batch snapshot -i`) on every click in the batch even though `purchase_check` presses nothing.
6. **Split `focus` + `eval` on download clicks:** `act()` ran two separate `agent-browser` calls (`focus @ref`, then `eval a[download]`) before clicking.

#### What we changed and why
- Added `already_settled: bool | None = None` to `PageBrowser.snapshot()` and passed `already_settled=not busy` from `act()`.
- Removed the standalone `network requests --clear` call from `settle()` and merged it into `snapshot()`'s `agent-browser batch` when `settled` is true.
- Gated `CdpClient` / `Downloads` initialization in `run()` to `command in ("navigate", "act")`.
- Checked if `config.json` already equals `"{}"` before staging a temp file.
- In `purchase_check()`, took one `snapshot -i` upfront and reused the parsed tree across all click steps.
- In `act()`, batched `["focus", f"@{ref}"]` and `["eval", "Boolean(document.activeElement?.closest('a[download]'))"]` into a single `self.step([...])` call.
- **Wave 3:** Saved `Tabs.begin()`'s already-fetched `page_tabs(port)` list (`self.initial_tabs`) so `run()` skips a second redundant `GET /json/list` HTTP call in `front_tab()`, and merged `navigate()`'s two sequential 50 ms polling loops (`network requests` then `document.readyState`) into a single batched loop.

#### How to port to another Rakazo version
- All 6 changes live exclusively in `infra/sandboxes/computer/rakazo-page-browser` (and are automatically deployed to hosted sandboxes by `installPageBrowserFilesCommand()`, or baked into Docker images on rebuild).
- Verify syntax with `python3 -m py_compile infra/sandboxes/computer/rakazo-page-browser`.

---

## Pillar 3: Backend Service Speed & Streaming

### 3.1 Ephemeral In-Process `thread.progress` Streaming

- **Reference files:**
  - `packages/db/src/threads/event-stream.ts` (`publishEphemeralThreadProgress`, `followThreadEvents`)
  - `packages/db/src/index.ts` (export `publishEphemeralThreadProgress`)
  - `packages/core/src/threads/thread-snapshot-events.ts` (`reduce`)
  - `packages/adapters/src/runs/turn/run-turn.ts` (`streamText`)

#### Why it was slow
While an LLM streamed tokens, `streamText()` called `flushProgress()` every **250 ms**, which executed a full durable event write:
1. Interactive Postgres transaction locking the `threads` row (`UPDATE threads SET nextEventSeq = nextEventSeq + 1`).
2. `runs` lease check (`assertRunCanWriteHistory`).
3. AES-256-GCM encryption of `Event.payload` + `INSERT INTO events`.
4. `SELECT pg_notify('rakazo_events', ...)`.
5. Every subscriber waking up, running `SELECT * FROM events WHERE threadId = $1 AND seq > $2`, AES-GCM decrypting, and yielding to SSE.
6. On `finalizeRun()`, immediately running `DELETE FROM events WHERE runId = ... AND type = 'thread.progress'`.

#### What we changed and why
Implemented a **hybrid ephemeral + durable checkpoint** pipeline:
1. **In-process ephemeral bus (`event-stream.ts`):**
   - `publishEphemeralThreadProgress()` delivers `thread.progress` events with `seq: 0` and `{ text: redactedFullText, streaming: true }` directly to in-process `followThreadEvents()` subscribers — **0 DB queries, 0 locks, 0 encryption, 0 `pg_notify`**.
   - Pending ephemeral events are coalesced per `runId` so slow consumers never accumulate memory.
   - `followThreadEvents()` tracks `dbDirty` separately from `latch.notify()`, so ephemeral wakes never trigger a Postgres query.
2. **Cursor & deduplication safety (`thread-snapshot-events.ts` & `event-stream.ts`):**
   - `reduceThreadSnapshot` treats `event.seq === 0 && event.type === "thread.progress"` as ephemeral: it applies the update without rejecting it for `seq <= prev.cursor` and **without advancing `prev.cursor`**.
   - Because ephemeral updates carry full accumulated `{ text }` (idempotent replacement) while durable checkpoints carry `{ delta }` (for existing test & replay compatibility), `followThreadEvents()` tracks `ephemeralSeenRuns` and skips yielding redundant durable streaming `delta` events for runs that already received newer ephemeral full-text progress on the same SSE stream (while still advancing `seq`). Any non-progress event or `reset: true` clears `runId` from `ephemeralSeenRuns`.
3. **Cadence in `streamText()` (`run-turn.ts`):**
   - First chunk flushes durably immediately (recording `firstResponseAt` and seeding cross-replica / reconnect state).
   - Live ephemeral updates fire every **40 ms** (6.2x lower latency).
   - Durable DB checkpoints fire every **1,000 ms** (4x fewer Postgres write txns / row locks / DELETEs) and at turn/tool/steering boundaries.

#### How to port to another Rakazo version
- Update all 3 layers together:
  1. Server bus + `followThreadEvents` (`@rakazo/db`)
  2. Client snapshot reducer (`@rakazo/core` — must allow `seq === 0 && type === "thread.progress"` without advancing `cursor`)
  3. Turn streamer (`@rakazo/adapters`)
- **Security invariant:** In `followThreadEvents()`, only subscribe to the ephemeral bus when `currentDbContext()?.kind === "tenant"`, key listeners strictly by `${spaceId}\0${threadId}`, and verify `event.spaceId === tenantSpaceId` on delivery. Never put message text onto the shared Postgres `NOTIFY` channel.

---

### 3.2 Parallelizing the `assembleRunTurn()` Waterfall

- **Reference file:**
  - `packages/adapters/src/runs/assembly/run-assembly.ts` (`assembleRunTurn`, `turnMayStillStart`)

#### Why it was slow
`assembleRunTurn()` executed 16 sequential `await`s before opening the LLM stream, even though several lookups had no data dependencies on each other. In addition, `turnMayStillStart()` queried `prisma.run.findUnique({ where: { id: runId } })` twice when `heldForTakeover` was true.

#### What we changed and why
- Started `startTurnModel()` and `hostedMediaWithinAllowance() -> resolveRunMediaSources()` immediately after `loadRunRecords()`, running them concurrently with `connectRun() -> readThreadHistory() -> loadTurnContext()`.
- Started `loadModelFallbacks()` immediately after `resolveRunCapabilities()`, running it concurrently with `recentChatMeetings()`, `selectRunTools()`, `loadComputerInstructions()`, `createRunContext()`, and `buildTurnPrompt()`.
- Guarded early returns (`!model`, `!turnMayStillStart`) with `bestEffort(...)` on any unawaited background promises so rejections are never unhandled or silently swallowed.
- Combined the two `prisma.run.findUnique` queries in `turnMayStillStart()` into one query selecting `checkpoint` conditionally when `heldForTakeover` is true.

#### How to port to another Rakazo version
- Trace the data-dependency DAG of your turn-assembly function and overlap every independent async lookup with `Promise.all` or early-started promises.
- Always attach error handling (`bestEffort` or `.catch`) to early-started promises on every early-return branch.

---

### 3.2b Parallelizing `loadRunRecords()` User Labs & Thread Attachment Materialization (Wave 3)

- **Reference files:**
  - `packages/adapters/src/runs/assembly/run-assembly-records.ts` (`loadRunRecords`)
  - `packages/adapters/src/runs/assembly/run-assembly-capabilities.ts` (`prepareRunComputer`, `getRunComputer`)

#### Why it was slow
1. `loadRunRecords()` fetched `bot.findUniqueOrThrow` and then sequentially ran `user.findUnique({ where: { id: bot.userId }, select: { labs: true } })` after it resolved.
2. `prepareRunComputer()` ran `listCurrentTurnFiles()` and `listRecentThreadFiles()` sequentially, and `getRunComputer()` ran `materializeCurrentTurnFiles()` and `materializeEarlierFiles()` sequentially before the first tool command could execute.

#### What we changed and why
- Added `user.findUnique({ where: { id: run.userId }, select: { labs: true } })` into `loadRunRecords()`'s parallel `Promise.all` batch; when `bot.userId === run.userId` (the common personal-space case), zero sequential follow-up query is needed (and shared-space bots owned by another user fall back seamlessly to querying `bot.userId`).
- Parallelized `listCurrentTurnFiles()` and `listRecentThreadFiles()` via `Promise.all`.
- Parallelized `materializeCurrentTurnFiles()` and `materializeEarlierFiles()` inside `getRunComputer()` while preserving exact queue-shift retry semantics on failure.

---

### 3.3 Eliminating `assertSpaceNotPaused` Per-RPC Round Trips

- **Reference files:**
  - `packages/db/src/database/scope.ts` (`requireMembershipStatus`, `requireMembership`, `firstMembership`)
  - `apps/api/src/auth/request-session.ts` (`requestSession`, `sessionActor`)
  - `apps/api/src/http/rpc-route.ts`
  - `apps/api/src/routes/context.ts` (`signedIn` middleware)

#### Why it was slow
Every authenticated HTTP/RPC request ran `requireMembership()` (`spaceMember.findFirst`) and then immediately ran a **second** Postgres query (`assertSpaceNotPaused` / `spacePaused` -> `space.findUnique`) before the handler executed.

#### What we changed and why
- Added `requireMembershipStatus()` in `scope.ts` which selects `{ spaceId: true, space: { select: { pausedAt: true } } }` in the exact same query (with `requireMembership()` delegating to it so existing callers and `toEqual(actor)` tests stay unchanged).
- Threaded `spacePaused` from `requestSession()` into the oRPC context (`rpc-route.ts`) and `sessionActor()`.
- In `signedIn` middleware (`context.ts`), checked `context.spacePaused` directly (zero extra DB queries on HTTP/RPC calls, zero cache staleness!) while falling back to `assertSpaceNotPaused()` when `context.spacePaused === undefined` (e.g., direct unit-test router calls).

#### How to port to another Rakazo version
- Join `space: { select: { pausedAt: true } }` into your membership lookup, pass the boolean through request context, and keep the fallback query when the context field is omitted.

---

### 3.4 Right-Sizing Default Postgres Pool (`DB_POOL_MAX`)

- **Reference file:**
  - `packages/db/src/database/client.ts` (`DEFAULT_POOL_MAX`)

#### Why it was slow
`DEFAULT_POOL_MAX` was `4`, while `loadRunRecords()` fires up to 16 concurrent queries in a single `Promise.all` (and API processes also execute turns in-process alongside incoming RPC traffic), immediately saturating the pool and queueing queries behind checkout.

#### What we changed and why
- Raised `DEFAULT_POOL_MAX` from `4` to `12` (still overridable via `DB_POOL_MAX` or `options.poolMax`).
- When porting, ensure your Postgres `max_connections` (or PgBouncer pool size) accommodates `12 * api_replicas + worker_pools`.

---

## Multi-Tenant Security Checklist (Must Hold in Every Fork)

When porting these optimizations to another version of Rakazo, verify all five isolation boundaries remain intact:

1. **Postgres RLS untouched:** Never bypass or cache across tenants. `requireMembershipStatus` runs per request with zero cross-request caching; `withRowLevelSecurity` and `asTenant` remain unchanged.
2. **Ephemeral streaming strictly tenant-scoped:** In-process listeners must only register when `currentDbContext()?.kind === "tenant"`, key by `${spaceId}\0${threadId}`, and assert `event.spaceId === tenantSpaceId`. Never place message content on the shared Postgres `NOTIFY` channel.
3. **Clean base snapshots:** Shared snapshots (`BOAT_COMPUTER_SNAPSHOT`) must only be built from clean `noEnv: true` VMs with zero tenant/bot data.
4. **Confined archive extraction:** `writeWorkspaceArchive()` must normalize and validate every path via `normalizeWorkspacePath()`, extract with `--no-same-owner --no-overwrite-dir` into the workspace root, and delete temporary archives in `finally`.
5. **Lease-scoped warm screens:** `LinuxDesktop.warmScreens` must include `computer.id`, `screenSessionKey`, and `screenLeaseId` in its key, invalidate on `stopBrowsers`/`releaseScreen`, and never retry exit code `75`.
6. **Claim-once standby pool:** Clean standbys (`standbyPoolSize`) must be built with `noEnv: true` and zero tenant/bot IDs, tracked in `unreferencedMachines`, permanently removed on first claim, never returned to the pool, and deleted on shutdown (`drainStandbyPool`).

---

## Verification Commands

When porting to another version, run:
- `pnpm checks` (repo conventions, ratchet rules, dependency boundaries)
- `pnpm --filter @rakazo/core --filter @rakazo/db --filter @rakazo/adapters --filter @rakazo/api check` (typecheck)
- `python3 -m py_compile infra/sandboxes/computer/rakazo-page-browser`
- Focused Vitest suites:
  - `packages/adapters/src/providers/computer/boat/boat-sandbox.test.ts`
  - `packages/adapters/src/computers/screens/linux-desktop.prepare.test.ts`
  - `packages/adapters/src/computers/computer-workspace.test.ts`
  - `packages/adapters/src/storage/workspace-archive.test.ts`
  - `packages/adapters/src/payments/purchase-gate.test.ts`
  - `packages/adapters/src/runs/executor/executor-lazy-computer.test.ts`
  - `packages/adapters/src/runs/executor/executor-user-progress.test.ts`
  - `packages/db/src/database/scope.test.ts`
  - `packages/db/src/threads/events.test.ts`
  - `packages/core/src/threads/thread-snapshot-events.test.ts`
