import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { EgressPolicySchema } from "@rakazo/contracts";
import { boundedSandboxCommandTimeoutMs } from "@rakazo/core/node/sandbox-command";
import { getLogger } from "@rakazo/logging";
import { requestLogging } from "@rakazo/logging/hono";
import type Docker from "dockerode";
import type { Context } from "hono";
import { Hono } from "hono";
import { z } from "zod";
import { computerControlEndpoint, controlDesktop } from "./computer-control.js";
import { computerGpuMatches, resolveComputerGpu } from "./computer-gpu.js";
import { computerHomeVolumeFor, homeMountMatches } from "./computer-homes.js";
import {
  computerLocaleFields,
  computerLocaleMatches,
  resolveComputerLocale,
} from "./computer-locale.js";
import {
  assertComputerMountSources,
  COMPUTER_GID,
  COMPUTER_IMAGE,
  COMPUTER_UID,
  COMPUTER_USER,
  computerBridgeNameFor,
  computerBrowserProxyPacMatches,
  computerComputeGpusMatch,
  computerDnsMatches,
  computerHomeStorage,
  computerMountsMatch,
  computerNetworkNameFor,
  computerNetworkOwnerFor,
  containerCreateOptions,
  containerNameFor,
  containerNetworkName,
  controlPortPublicationMatches,
  hostComputerUser,
  resolveSpaceComputerLimit,
  screenPorts,
  screenPublicationMatches,
  screenUrlWithToken,
  xdotoolCommand,
} from "./computer-spec.js";
import {
  computerBrowserProxyPacUrl,
  computerComputeGpus,
  computerDns,
  computerGpu,
  computerHomes,
  computerMounts,
  controlViaLoopback,
  dataDir,
  docker,
  inspectSupervisorContainer,
  screenNetworkMode,
  supervisorToken,
} from "./context.js";
import { computerEgressMode, computerEgressReport, ensureComputerEgress } from "./egress.js";
import {
  applyContainerActions,
  observeContainer,
  runContainerCommand,
  writeContainerFile,
} from "./exec.js";
import {
  ensureComputerEgressChain,
  ensureGovernedBase,
  readComputerEgress,
  removeComputerEgress,
  setComputerEgress,
} from "./governed-egress.js";
import { assertComputerHomeWritable } from "./home-ownership.js";
import {
  assertBotHomePath,
  ComputerIdentityError,
  countSpaceContainers,
  findBotContainer,
  isRakazoContainer,
  managedContainer,
} from "./identity.js";
import { withBotLifecycleLock, withSpaceComputerLock } from "./locks.js";
import {
  computerNetworkName,
  ensureBotNetwork,
  inspectNetworkIfPresent,
  reclaimComputerNetwork,
  reconnectBotComputer,
  removeBotNetwork,
  removeUnusedComputerNetwork,
} from "./networks.js";
import { publishedScreenUrl } from "./readiness.js";
import { logRequestFailure } from "./request-failures.js";
import { limitSupervisorRequestBody, supervisorFileWriteSchema } from "./request-limits.js";
import {
  computerScreenBoots,
  computerScreens,
  ensureManagedScreen,
  managedScreen,
  setInteractiveScreen,
  withComputerScreenLock,
} from "./screens.js";
import {
  assertRequestIdentity,
  attemptComputerControl,
  clearComputerScreenRegistry,
  completeWarmReleasedScreen,
  computerActionSchema,
  computerCommandEnv,
  controlHandlesActions,
  createComputerWithNameRetry,
  currentComputerScreens,
  hasValidBearerToken,
  interactiveScreenCommand,
  normalizeWorkspaceRelative,
  pageBrowserNotReady,
  preferComputerControl,
  quiesceBrowserProfilesCommand,
  refusedCommand,
  releaseAssignedScreen,
  removeOwnedComputer,
  screenReleaseStopCommand,
  shouldReplayComputerActions,
  stopExtraScreenCommand,
  teardownReleasedScreen,
  terminalCommand,
  toSandboxInput,
  workspaceTarget,
} from "./supervisor-logic.js";

const app = new Hono();

export { app as supervisorApp };

app.use("*", requestLogging());

/** The bot, Space, and screen a request acts for, as the API sends them. */
function identityHeaders(c: Context) {
  return {
    botId: c.req.header("x-rakazo-bot-id"),
    spaceId: c.req.header("x-rakazo-space-id"),
    screenId: c.req.header("x-rakazo-screen-id"),
    screenLeaseId: c.req.header("x-rakazo-screen-lease-id"),
  };
}

/** The only paths that answer without the service token. */
export const SUPERVISOR_PUBLIC_PATHS: ReadonlySet<string> = new Set(["/health"]);

app.use("*", async (c, next) => {
  if (
    !SUPERVISOR_PUBLIC_PATHS.has(c.req.path) &&
    !hasValidBearerToken(c.req.header("authorization"), supervisorToken)
  ) {
    return c.json({ error: "unauthorized" }, 401);
  }
  await next();
});

app.get("/health", (c) => c.json({ ok: true, image: COMPUTER_IMAGE, egress: computerEgressMode }));
app.get("/diagnostics/egress", async (c) => {
  // Governed computers start only once the gate holds the base rules, so the check installs them.
  if (computerEgressMode === "governed") {
    try {
      await ensureGovernedBase();
    } catch (error) {
      return c.text(
        `egress gate not ready: ${error instanceof Error ? error.message : String(error)}`,
        503,
      );
    }
  }
  return c.text(computerEgressReport());
});

app.use("/computers", limitSupervisorRequestBody);
app.use("/computers/*", limitSupervisorRequestBody);

app.post("/computers", async (c) => {
  // Checked at the start itself: the host may have restarted with other settings since the
  // control plane last checked it, and a governed computer must never start ungoverned.
  if (c.req.header("x-rakazo-egress") === "governed" && computerEgressMode !== "governed")
    return c.json({ error: "this host does not govern computer egress" }, 409);
  const headers = identityHeaders(c);
  const body = z
    .object({
      botId: z.string().min(1),
      homePath: z.string().min(1),
      spaceId: z.string().min(1),
      ...computerLocaleFields,
    })
    .parse(await c.req.json());
  const locale = resolveComputerLocale(body);
  try {
    assertRequestIdentity(headers.botId, headers.spaceId, {
      botId: body.botId,
      spaceId: body.spaceId,
    });
    return await withBotLifecycleLock(body.botId, async () => {
      await ensureComputerEgress();
      // Before anything can start: a governed computer with no chain yet gets one that denies all.
      if (computerEgressMode === "governed") await ensureComputerEgressChain(body.botId);
      // Docker resolves the render node anew on every start, so check it again now.
      const gpu = computerGpu && resolveComputerGpu();
      const runtimeInfo = await inspectSupervisorContainer();
      // A containerized supervisor's host paths (data directory, Docker socket) are known only now.
      assertComputerMountSources(
        computerMounts,
        (runtimeInfo?.Mounts ?? []).map((mount) => mount.Source),
      );
      const networkMode = computerNetworkName(body.botId, runtimeInfo);
      const networkOwner = computerNetworkOwnerFor(dataDir, runtimeInfo);
      const serviceHomePath = path.resolve(body.homePath);
      const hostUid = process.getuid?.();
      const hostGid = process.getgid?.();
      const volumeHome = computerHomes === "volume";
      if (!volumeHome) {
        assertBotHomePath(serviceHomePath, body.botId);
        // The API normally creates the home. A non-root standalone supervisor may
        // do so as the same user, but a root supervisor must never create or chown
        // user-controlled paths at runtime; Compose data-init handles legacy data.
        if (hostUid !== 0) await mkdir(serviceHomePath, { recursive: true });
      }
      // A volume home lives only on this host; the API's path names nothing here.
      const storage = volumeHome
        ? { homePath: "", homeVolume: { name: computerHomeVolumeFor(body.botId), subpath: "" } }
        : await computerHomeStorage(
            serviceHomePath,
            dataDir,
            runtimeInfo,
            async () => (await docker.version()).ApiVersion,
          );
      const computerUser = runtimeInfo ? COMPUTER_USER : hostComputerUser(hostUid, hostGid);
      const existing = await findBotContainer(body.botId, body.spaceId);
      if (existing) {
        const info = await existing.inspect();
        const desired = await docker.getImage(COMPUTER_IMAGE).inspect();
        const controlPublishOk = controlPortPublicationMatches(
          info.HostConfig.PortBindings,
          controlViaLoopback,
        );
        const botNetwork =
          networkMode === computerNetworkNameFor(body.botId) ? networkMode : undefined;
        let endpoint = botNetwork ? info.NetworkSettings?.Networks?.[botNetwork] : undefined;
        let botNetworkInfo =
          botNetwork && (computerEgressMode !== "open" || !info.State.Running)
            ? await inspectNetworkIfPresent(botNetwork)
            : undefined;
        // An IPv4-only network left by the daemon fallback outlives a crash (no
        // /stop to hand it back). Give it back here — the same safe removal the
        // stop path uses — so the reconnect below recreates it IPv6-first. On a
        // host without IPv6 this costs one failed dual-stack create plus the
        // IPv4 create per resume.
        let recreateForIpv6 = false;
        if (
          computerEgressMode === "open" &&
          botNetwork &&
          endpoint &&
          !info.State.Running &&
          botNetworkInfo &&
          botNetworkInfo.EnableIPv6 !== true
        ) {
          await removeUnusedComputerNetwork(botNetwork, existing.id).catch((error) => {
            getLogger().error("computer network reclaim failed", error);
          });
          recreateForIpv6 = !(await inspectNetworkIfPresent(botNetwork));
          // A partial cleanup may have disconnected the computer yet left the
          // network in place; the cached endpoint would then still match the
          // surviving network and the resume would start with no attachment.
          // Re-read both and reconnect whenever the endpoint is absent or stale.
          endpoint = (await existing.inspect()).NetworkSettings?.Networks?.[botNetwork];
          botNetworkInfo = await inspectNetworkIfPresent(botNetwork);
        }
        // A stop gives the network back after disconnecting the computer, and a
        // network removed or recreated under a stopped computer leaves its endpoint
        // on the old network ID. Either way it rejoins the network before starting:
        // Docker would start it with no network, or not at all.
        const reconnect =
          Boolean(botNetwork) &&
          !info.State.Running &&
          (recreateForIpv6 || !endpoint || botNetworkInfo?.Id !== endpoint.NetworkID);
        // A network created while egress was open keeps a generic br-* bridge
        // the host ruleset does not match, so restricted mode must not resume a
        // computer on it — the replace path rekeys the network instead.
        const restrictedBridgeOk =
          !botNetwork ||
          reconnect ||
          computerEgressMode === "open" ||
          botNetworkInfo?.Options?.["com.docker.network.bridge.name"] ===
            computerBridgeNameFor(body.botId);
        if (
          info.Image === desired.Id &&
          // A named-network container must also still be attached: a network
          // deleted mid-recreate leaves HostConfig.NetworkMode set while
          // NetworkSettings is empty, and resuming that yields no connectivity.
          (!networkMode ||
            (containerNetworkName(info) === networkMode &&
              (reconnect || Boolean(info.NetworkSettings?.Networks?.[networkMode])))) &&
          restrictedBridgeOk &&
          info.Config.User === computerUser &&
          // DNS is fixed when a container is created, so a changed setting replaces it.
          computerDnsMatches(info.HostConfig.Dns, computerDns) &&
          // So are host mounts: an added, changed or removed one replaces the computer.
          computerMountsMatch(info, computerMounts) &&
          // So is the render node with its group.
          computerGpuMatches(info, gpu) &&
          // And GPUs: turning them on or off, or changing the count, replaces it too.
          computerComputeGpusMatch(info.HostConfig.DeviceRequests, computerComputeGpus) &&
          // So are the owner's time zone and language.
          computerLocaleMatches(info.Config.Env, locale) &&
          // And the bot browser's proxy auto-config.
          computerBrowserProxyPacMatches(info.Config.Env, computerBrowserProxyPacUrl) &&
          controlPublishOk &&
          screenPublicationMatches(info.HostConfig.PortBindings) &&
          homeMountMatches(info, storage) &&
          // A computer that cannot rejoin its network is replaced below instead.
          (!reconnect ||
            (await reconnectBotComputer(existing, body.botId, networkOwner, Boolean(endpoint))))
        ) {
          const started = !info.State.Running;
          if (started) await existing.start();
          return c.json({
            id: existing.id,
            image: COMPUTER_IMAGE,
            resumed: true,
            started,
          });
        }
      }

      // Under a space cap, serialize count+create and incompatible replace (remove+create)
      // per space inside the bot lock. Replacements skip the admission check but still
      // take the lock so a temporary free slot cannot be stolen by another bot's create.
      // Lock order is always bot → space; never take a bot lock while holding a space lock.
      const spaceComputerLimit = resolveSpaceComputerLimit();
      const createComputer = async () => {
        if (!existing && spaceComputerLimit > 0) {
          const currentCount = await countSpaceContainers(body.spaceId);
          if (currentCount >= spaceComputerLimit) {
            return c.json(
              { error: `Computer limit reached for space (max: ${spaceComputerLimit})` },
              429,
            );
          }
        }

        // Existing containers with the current image already use the selected user.
        // Before replacing or creating a container, validate its home without
        // privileged filesystem mutations that could escape via concurrent renames.
        // Match hostComputerUser(): missing/root host identity falls back to 1000:1000.
        const effectiveUid =
          runtimeInfo || hostUid === undefined || hostGid === undefined || hostUid === 0
            ? COMPUTER_UID
            : hostUid;
        const effectiveGid =
          runtimeInfo || hostUid === undefined || hostGid === undefined || hostUid === 0
            ? COMPUTER_GID
            : hostGid;
        if (!volumeHome)
          await assertComputerHomeWritable(serviceHomePath, effectiveUid, effectiveGid);
        const name = containerNameFor(body.botId);
        const createdNetwork =
          screenNetworkMode === "internal"
            ? undefined
            : await ensureBotNetwork(body.botId, networkOwner);
        const options = containerCreateOptions({
          name,
          image: COMPUTER_IMAGE,
          botId: body.botId,
          spaceId: body.spaceId,
          ...storage,
          user: computerUser,
          networkMode,
          controlToken: randomUUID(),
          publishControlPort: controlViaLoopback,
          dns: computerDns,
          mounts: computerMounts,
          gpu,
          computeGpus: computerComputeGpus,
          browserProxyPacUrl: computerBrowserProxyPacUrl,
          locale,
        });
        let container: Docker.Container | undefined;
        const removeNamedComputer = () =>
          removeOwnedComputer(
            docker.getContainer(name),
            (id) => docker.getContainer(id).remove({ force: true }),
            (info) => isRakazoContainer(info, body.botId, body.spaceId),
            (id) => clearComputerScreenRegistry(computerScreens, computerScreenBoots, id),
          );
        try {
          if (existing) {
            await withComputerScreenLock(existing.id, async () => {
              try {
                await existing.remove({ force: true });
              } catch (error) {
                if (!(await removeNamedComputer())) {
                  throw new Error("Failed to remove existing computer; name fallback failed", {
                    cause: error,
                  });
                }
              }
              clearComputerScreenRegistry(computerScreens, computerScreenBoots, existing.id);
            });
          }
          container = await createComputerWithNameRetry(
            () => docker.createContainer(options),
            removeNamedComputer,
          );
          await container.start();
        } catch (error) {
          // Never force removal: a lost start response may hide a running computer.
          // Docker also refuses network removal while any endpoint is attached.
          await container?.remove().catch(() => undefined);
          await createdNetwork?.remove().catch(() => undefined);
          throw error;
        }
        return c.json({
          id: container.id,
          image: COMPUTER_IMAGE,
          resumed: false,
        });
      };

      if (spaceComputerLimit > 0) {
        return await withSpaceComputerLock(body.spaceId, createComputer);
      }
      return await createComputer();
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logRequestFailure(error);
    return c.json({ error: message }, 500);
  }
});

app.get("/computers/:id", async (c) => {
  const headers = identityHeaders(c);
  const id = c.req.param("id");
  try {
    const { info } = await managedContainer(id, headers.botId, headers.spaceId);
    return c.json({
      id,
      running: Boolean(info.State.Running),
      image: info.Config.Image,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logRequestFailure(error);
    return c.json({ error: message }, 404);
  }
});

const EXEC_KEEP_ALIVE_MS = 15_000;

app.post("/computers/:id/exec", async (c) => {
  const headers = identityHeaders(c);
  const id = c.req.param("id");
  const body = z
    .object({
      argv: z.array(z.string()),
      cwd: z.string().optional(),
      env: z.record(z.string(), z.string()).optional(),
      timeoutMs: z.number().int().positive().optional(),
    })
    .parse(await c.req.json());
  const timeoutMs = boundedSandboxCommandTimeoutMs(body.timeoutMs);
  let container: Docker.Container;
  let layout: ReturnType<typeof screenPorts> | undefined;
  try {
    const managed = await managedContainer(id, headers.botId, headers.spaceId);
    // Docker would fail the exec inside the stream; answer up front so the caller can boot it.
    if (!managed.info.State.Running) return c.json({ error: "computer is not running" }, 409);
    container = managed.container;
    const screenId = headers.screenId || headers.botId || id;
    // Only the bot's own screen: without one, a graphical command fails instead of using another's.
    const screenIndex = computerScreens.get(id)?.get(screenId)?.index;
    layout = screenIndex === undefined ? undefined : screenPorts(screenIndex);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logRequestFailure(error);
    return c.json({ stdout: "", stderr: message, code: 1 }, 200);
  }
  const encoder = new TextEncoder();
  let stopKeepAlive = () => {};
  let resumeOutput: (() => void) | undefined;
  const stream = new ReadableStream<Uint8Array>({
    pull() {
      resumeOutput?.();
    },
    // Keep draining the command after a disconnect without queueing any more output.
    cancel() {
      stopKeepAlive();
      resumeOutput?.();
    },
    start(controller) {
      let closed = false;
      const waitForReader = async () => {
        while (!closed && (controller.desiredSize ?? 0) <= 0) {
          await new Promise<void>((resolve) => {
            resumeOutput = resolve;
          });
          resumeOutput = undefined;
        }
      };
      const send = async (event: {
        type: "stdout" | "stderr" | "exit";
        data?: string;
        code?: number;
      }) => {
        await waitForReader();
        if (closed) return;
        controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        await waitForReader();
      };
      // Readers skip blank lines. Skip keep-alives while output is waiting to be read.
      const keepAlive = setInterval(() => {
        if (!closed && (controller.desiredSize ?? 0) > 0) {
          controller.enqueue(encoder.encode("\n"));
        }
      }, EXEC_KEEP_ALIVE_MS);
      stopKeepAlive = () => {
        closed = true;
        clearInterval(keepAlive);
      };
      // Returning a pending start promise would prevent pull() from running.
      void (async () => {
        try {
          const result = await runContainerCommand(
            container,
            body.argv.length ? body.argv : ["/bin/echo", "ready"],
            {
              workingDir: body.cwd ?? "/home/rakazo",
              env: [
                ...computerCommandEnv(layout),
                ...Object.entries(body.env ?? {}).map(([k, v]) => `${k}=${v}`),
              ],
              timeoutMs,
              onOutput: (chunk) => send({ type: chunk.stream, data: chunk.data }),
            },
          );
          await send({ type: "exit", code: result.code });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await send({ type: "stderr", data: message });
          await send({ type: "exit", code: 1 });
        } finally {
          if (!closed) controller.close();
          stopKeepAlive();
        }
      })();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    },
  });
});

// The bot's folder in the computer's home that files its page downloads, and PDFs its tabs show, are saved to.
const downloadFolder = z.string().min(1).max(1024).optional();

app.post("/computers/:id/browser", async (c) => {
  const headers = identityHeaders(c);
  // Read eagerly so the Node HTTP adapter observes disconnects during screen setup too.
  const signal = c.req.raw.signal;
  signal.throwIfAborted();
  const parsed = z
    .discriminatedUnion("command", [
      z.object({
        command: z.literal("navigate"),
        url: z
          .string()
          .url()
          .max(8192)
          .refine((value) => {
            if (!URL.canParse(value)) return false;
            const url = new URL(value);
            return /^https?:$/.test(url.protocol) && !url.username && !url.password;
          }),
        downloads: downloadFolder,
      }),
      z.object({
        command: z.literal("snapshot"),
        query: z.string().max(200).optional(),
        downloads: downloadFolder,
      }),
      z.object({
        command: z.literal("purchase_check"),
        // Only clicks are looked at; `desktop` asks about a click or key on the screen instead.
        actions: z
          .array(z.object({ kind: z.string().max(40), ref: z.string().max(200).optional() }))
          .max(24)
          .optional(),
        desktop: z.boolean().optional(),
        enter: z.boolean().optional(),
        unplaced: z.boolean().optional(),
        points: z
          .array(z.object({ x: z.number().finite(), y: z.number().finite() }))
          .max(24)
          .optional(),
      }),
      z.object({
        command: z.literal("act"),
        downloads: downloadFolder,
        actions: z
          .array(
            z.discriminatedUnion("kind", [
              z.object({
                kind: z.literal("click"),
                ref: z.string().min(1).max(200),
                // The user approved a purchase click on this site (see rakazo-page-browser).
                approved: z.boolean().optional(),
                // Empty for a page without a host (about:blank, data:, file:).
                site: z.string().max(253).optional(),
                label: z.string().max(200).optional(),
                amount: z.string().max(100).optional(),
              }),
              z.object({
                kind: z.literal("upload"),
                ref: z.string().min(1).max(200),
                paths: z.array(z.string().min(1).max(1024)).min(1).max(10),
                roots: z.array(z.string().min(1).max(1024)).max(2).optional(),
              }),
              z.object({
                kind: z.literal("pay_token"),
                text: z.string().min(1).max(4096),
                origin: z.string().url().max(2048),
                merchantAccountId: z.string().min(1).max(128),
              }),
              z
                .object({
                  kind: z.enum(["fill", "type"]),
                  ref: z.string().min(1).max(200).optional(),
                  text: z.string().max(32_000),
                  origin: z.string().url().max(2048).optional(),
                  field: z.enum(["username", "password", "card", "code"]).optional(),
                  cardField: z.enum(["number", "expiry", "cvc", "postal_code"]).optional(),
                })
                // The field decides which input types the helper accepts for a saved login or card.
                .refine((step) => !step.origin || step.field, "A saved login fill needs its field")
                // A card detail is hidden and checked only when bound to the merchant's origin.
                .refine(
                  (step) => step.field !== "card" || step.origin,
                  "A card fill needs its origin",
                )
                // A one-time code goes into one field of the site that asked for it.
                .refine(
                  (step) =>
                    step.field !== "code" || (step.kind === "fill" && step.ref && step.origin),
                  "A code fill needs its ref and origin",
                )
                .refine(
                  (step) =>
                    step.cardField
                      ? step.kind === "fill" && step.field === "card" && !step.ref
                      : Boolean(step.ref),
                  "A fill needs either its ref or, for a card, its card field",
                ),
            ]),
          )
          .min(1)
          .max(24),
      }),
    ])
    .safeParse(await c.req.json());
  // Refused here, before anything reaches the computer: the caller learns by this code alone that
  // nothing ran, and may keep a one-time code for another try.
  if (!parsed.success) {
    return c.json(
      { ok: false, code: "invalid_browser_request", error: "Invalid page browser request" },
      400,
    );
  }
  const body = parsed.data;
  const carriesSavedLogin =
    body.command === "act" && body.actions.some((step) => "origin" in step && step.origin);
  const screen = (reuseRecent: boolean) =>
    managedScreen(
      c.req.param("id"),
      headers.botId,
      headers.spaceId,
      headers.screenId,
      headers.screenLeaseId,
      true,
      reuseRecent,
    );
  const runHelper = ({ container, layout }: Awaited<ReturnType<typeof screen>>) =>
    runContainerCommand(
      container,
      // Arguments go over stdin: origin-bound fills carry saved logins and cards, and argv is
      // readable by any process in the computer, including the bot's own shell. Other commands
      // also keep the argv copy so a computer still on an older image keeps working until it is
      // replaced.
      [
        "/usr/local/bin/rakazo-page-browser",
        body.command,
        ...(carriesSavedLogin ? [] : [JSON.stringify(body)]),
      ],
      {
        env: [
          `DISPLAY=${layout.display}`,
          `RAKAZO_CDP_PORT=${layout.debugPort}`,
          "HOME=/home/rakazo",
          "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
          "RAKAZO_BROWSER_WATCH_STDIN=1",
          "RAKAZO_BROWSER_ARGS_STDIN=1",
          ...(process.env.RAKAZO_BROWSER_UPLOAD_MAX_BYTES !== undefined
            ? [`RAKAZO_BROWSER_UPLOAD_MAX_BYTES=${process.env.RAKAZO_BROWSER_UPLOAD_MAX_BYTES}`]
            : []),
        ],
        timeoutMs: 25_000,
        signal,
        stdin: `${JSON.stringify(body)}\n`,
      },
    );
  try {
    const reusable = await screen(true);
    let result = await runHelper(reusable);
    // A reused screen skipped setup, so a browser that has since exited gets it before one retry. A
    // purchase check presses nothing and never starts the browser again: no browser has nothing to buy.
    if (reusable.reused && body.command !== "purchase_check" && pageBrowserNotReady(result))
      result = await runHelper(await screen(false));
    // Exit 2 is the page browser refusing the command before touching the page (an older
    // computer image does not know it). Pass its reply on, as LinuxDesktop does, so a caller
    // can tell "cannot check" from a check that failed.
    if (result.code === 2 && Buffer.byteLength(result.stdout) <= 512 * 1024) {
      const refused = refusedCommand(result.stdout);
      if (refused) return c.json(refused);
    }
    // A nonzero exit or malformed output cannot establish which mutations ran.
    if (result.code !== 0 || Buffer.byteLength(result.stdout) > 512 * 1024) {
      throw new Error(
        /command timed out/.test(result.stderr)
          ? `Page browser timed out; the page may be busy or blocked by a dialog. ${
              body.command === "act"
                ? "Inspect the screen before continuing."
                : "Retry once before using other tools."
            }`
          : "Page browser unavailable or interrupted",
      );
    }
    return c.json(JSON.parse(result.stdout));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    logRequestFailure(error);
    return c.json({
      ok: false,
      fallback: "computer_act",
      uncertain: body.command === "act",
      error:
        detail && detail !== "Page browser unavailable or interrupted"
          ? detail
          : "Page browser unavailable or interrupted. Inspect the screen before continuing.",
    });
  }
});

app.post("/computers/:id/observe", async (c) => {
  const headers = identityHeaders(c);
  try {
    const { container, info, layout, browserProfile } = await managedScreen(
      c.req.param("id"),
      headers.botId,
      headers.spaceId,
      headers.screenId,
      headers.screenLeaseId,
    );
    const control = computerControlEndpoint(info);
    const observation = await preferComputerControl(
      control
        ? async () => {
            const result = await controlDesktop(
              control,
              [],
              layout.display,
              browserProfile,
              true,
              0,
            );
            if (!result.observation) throw new Error("computer control returned no observation");
            return result.observation;
          }
        : undefined,
      () => observeContainer(container, layout.display),
    );
    return c.json(observation);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logRequestFailure(error);
    return c.json({ error: message }, 500);
  }
});

app.post("/computers/:id/actions", async (c) => {
  const headers = identityHeaders(c);
  const body = z
    .object({
      actions: z.array(computerActionSchema).max(24),
      observe: z.boolean().optional(),
      settleMs: z.number().min(0).max(5_000).optional(),
    })
    .parse(await c.req.json());
  try {
    const { container, info, layout, browserProfile } = await managedScreen(
      c.req.param("id"),
      headers.botId,
      headers.spaceId,
      headers.screenId,
      headers.screenLeaseId,
    );
    const endpoint = computerControlEndpoint(info);
    const control =
      endpoint && controlHandlesActions(info.Config.Labels, body.actions) ? endpoint : undefined;
    const attempt = await attemptComputerControl(
      control
        ? () =>
            controlDesktop(
              control,
              body.actions,
              layout.display,
              browserProfile,
              body.observe !== false,
              body.settleMs ?? 0,
            )
        : undefined,
    );
    if (attempt.status === "failed") throw attempt.error;
    const controlResult = attempt.status === "ok" ? attempt.value : undefined;
    if (shouldReplayComputerActions(attempt) && body.actions.length)
      await applyContainerActions(container, body.actions, layout.display, browserProfile);
    if (shouldReplayComputerActions(attempt) && body.settleMs)
      await new Promise((resolve) => setTimeout(resolve, body.settleMs));
    return c.json({
      completed: controlResult?.completed ?? body.actions.length,
      ...(body.observe === false
        ? {}
        : {
            observation:
              controlResult?.observation ?? (await observeContainer(container, layout.display)),
          }),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logRequestFailure(error);
    return c.json({ error: message }, 500);
  }
});

app.get("/computers/:id/files", async (c) => {
  const headers = identityHeaders(c);
  try {
    const { container } = await managedContainer(c.req.param("id"), headers.botId, headers.spaceId);
    const relative = normalizeWorkspaceRelative(c.req.query("path") ?? "");
    const target = workspaceTarget(relative);
    if (c.req.query("mode") === "read") {
      const maxBytesRaw = c.req.query("maxBytes");
      const maxBytes = maxBytesRaw === undefined ? undefined : Number(maxBytesRaw);
      if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
        return c.json({ error: "invalid maxBytes" }, 400);
      }
      const script = [
        "import base64, sys",
        "target, limit = sys.argv[1], int(sys.argv[2])",
        "with open(target, 'rb') as source:",
        "  content = source.read() if limit < 0 else source.read(limit + 1)",
        "if limit >= 0 and len(content) > limit: sys.exit(42)",
        "sys.stdout.write(base64.b64encode(content).decode())",
      ].join("\n");
      const result = await runContainerCommand(container, [
        "python3",
        "-c",
        script,
        target,
        String(maxBytes ?? -1),
      ]);
      if (result.code === 42) {
        return c.json({ error: `computer file exceeds ${maxBytes} bytes` }, 413);
      }
      if (result.code !== 0) return c.json({ error: result.stderr || "file not found" }, 404);
      return c.json({ content: result.stdout.trim() });
    }
    const script = [
      "import json, os, stat, sys",
      "root, rel = sys.argv[1], sys.argv[2]",
      "out = []",
      "for item in os.scandir(root):",
      "  if item.is_symlink(): continue",
      "  info = item.stat(follow_symlinks=False)",
      "  child = '/'.join(x for x in (rel, item.name) if x)",
      "  out.append({'path': child, 'kind': 'dir' if item.is_dir(follow_symlinks=False) else 'file', 'size': info.st_size, **({'executable': True} if item.is_file(follow_symlinks=False) and bool(info.st_mode & stat.S_IXUSR) else {})})",
      "print(json.dumps(sorted(out, key=lambda x: x['path'])))",
    ].join("\n");
    const result = await runContainerCommand(container, [
      "python3",
      "-c",
      script,
      target,
      relative,
    ]);
    if (result.code !== 0) return c.json({ error: result.stderr || "directory not found" }, 404);
    return c.json(JSON.parse(result.stdout));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logRequestFailure(error);
    return c.json({ error: message }, 400);
  }
});

app.post("/computers/:id/files", async (c) => {
  const headers = identityHeaders(c);
  const body = supervisorFileWriteSchema().parse(await c.req.json());
  try {
    const { container } = await managedContainer(c.req.param("id"), headers.botId, headers.spaceId);
    const target = workspaceTarget(normalizeWorkspaceRelative(body.path));
    await writeContainerFile(
      container,
      target,
      Buffer.from(body.content, "base64"),
      body.executable,
    );
    return c.json({ ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logRequestFailure(error);
    return c.json({ error: message }, 400);
  }
});

app.get("/computers/:id/screen", async (c) => {
  const headers = identityHeaders(c);
  const id = c.req.param("id");
  try {
    const { container, info, layout, viewToken } = await managedScreen(
      id,
      headers.botId,
      headers.spaceId,
      headers.screenId,
      headers.screenLeaseId,
      false,
    );
    const screenUrl = await publishedScreenUrl(container, info, layout.viewPort);
    return c.redirect(screenUrlWithToken(screenUrl, viewToken));
  } catch (error) {
    logRequestFailure(error);
    return c.json({ error: "computer not found" }, 404);
  }
});

app.post("/computers/:id/screen-mode", async (c) => {
  const body = z
    .object({
      interactive: z.boolean(),
      controlToken: z
        .string()
        .regex(/^[A-Za-z0-9_-]{1,128}$/)
        .optional(),
      revokeControl: z.boolean().optional(),
    })
    .refine((value) => !value.interactive || value.controlToken, {
      message: "interactive screen requires a control token",
    })
    .parse(await c.req.json());
  try {
    const id = c.req.param("id");
    const { botId, spaceId, screenId, screenLeaseId } = identityHeaders(c);
    const { container, info } = await managedContainer(id, botId, spaceId);
    const { layout, viewToken } = await withComputerScreenLock(id, async () => {
      const screen = await ensureManagedScreen(
        id,
        container,
        botId,
        screenId,
        screenLeaseId,
        !body.interactive && body.revokeControl === false,
      );
      if (body.interactive || body.revokeControl !== false) {
        const changed = await setInteractiveScreen(
          container,
          body.interactive,
          body.controlToken,
          screen.layout,
        );
        const slot = computerScreens.get(id)?.get(screen.screenKey);
        if (slot && changed) {
          if (body.interactive) {
            slot.controlled = true;
            slot.controlToken = body.controlToken;
          } else {
            delete slot.controlled;
            delete slot.controlToken;
            if (slot.idleAt !== undefined) slot.idleAt = Date.now();
          }
        }
      }
      return screen;
    });
    const screenUrl = await publishedScreenUrl(
      container,
      info,
      body.interactive ? layout.controlPort : layout.viewPort,
    );
    return c.json({
      screenUrl: screenUrlWithToken(screenUrl, body.interactive ? body.controlToken! : viewToken),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logRequestFailure(error);
    return c.json({ error: message }, 400);
  }
});

app.post("/computers/:id/terminal", async (c) => {
  const body = z
    .object({
      controlToken: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
      cwd: z.string().max(4096).default(""),
    })
    .parse(await c.req.json());
  try {
    const id = c.req.param("id");
    const { botId, spaceId, screenId, screenLeaseId } = identityHeaders(c);
    const { container, info } = await managedContainer(id, botId, spaceId);
    const cwd = workspaceTarget(normalizeWorkspaceRelative(body.cwd));
    const terminalToken = randomUUID();
    const layout = await withComputerScreenLock(id, async () => {
      const screen = await ensureManagedScreen(
        id,
        container,
        botId,
        screenId,
        screenLeaseId,
        false,
      );
      const result = await runContainerCommand(
        container,
        [
          "bash",
          "-c",
          terminalCommand(body.controlToken, terminalToken, cwd, undefined, screen.layout),
        ],
        { env: computerCommandEnv(screen.layout) },
      );
      if (result.code === 75) throw new TerminalControlReleasedError();
      if (result.code !== 0) throw new Error(result.stderr || "terminal failed to start");
      return screen.layout;
    });
    const screenUrl = await publishedScreenUrl(container, info, layout.controlPort);
    return c.json({ terminalUrl: screenUrlWithToken(screenUrl, terminalToken) });
  } catch (error) {
    if (error instanceof TerminalControlReleasedError) {
      return c.json({ error: "screen control is not active" }, 409);
    }
    const message = error instanceof Error ? error.message : String(error);
    logRequestFailure(error);
    return c.json({ error: message }, 400);
  }
});

class TerminalControlReleasedError extends Error {}

app.post("/computers/:id/input", async (c) => {
  const headers = identityHeaders(c);
  const id = c.req.param("id");
  const body = z
    .object({
      input: z.object({
        kind: z.enum(["key", "pointer", "clipboard"]),
        key: z.string().optional(),
        modifiers: z.array(z.string()).optional(),
        x: z.number().optional(),
        y: z.number().optional(),
        button: z.enum(["left", "right"]).optional(),
        type: z.enum(["move", "down", "up", "click"]).optional(),
        text: z.string().optional(),
      }),
      leaseId: z.string().optional(),
    })
    .parse(await c.req.json());
  const input = toSandboxInput(body.input);
  try {
    const { container, layout } = await managedScreen(
      id,
      headers.botId,
      headers.spaceId,
      headers.screenId,
      headers.screenLeaseId,
    );
    const result = await runContainerCommand(container, [
      "env",
      `DISPLAY=${layout.display}`,
      ...xdotoolCommand(input),
    ]);
    if (result.code !== 0) {
      return c.json({ ok: false, error: "input failed" }, 500);
    }
    return c.json({ ok: true, leaseId: body.leaseId ?? null });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logRequestFailure(error);
    return c.json({ ok: false, error: message }, 500);
  }
});

app.delete("/computers/:id/screen", async (c) => {
  const headers = identityHeaders(c);
  // A later exec 404 ("no such exec") is a failed stop, not a missing computer.
  let containerFound = false;
  try {
    const id = c.req.param("id");
    const { container } = await managedContainer(id, headers.botId, headers.spaceId);
    containerFound = true;
    const screenId = headers.screenId || headers.botId || id;
    const cancelRunWork = c.req.header("x-rakazo-cancel-run-work") === "1";
    const keepScreenWarm = c.req.header("x-rakazo-preserve-screen") === "1" && !cancelRunWork;
    const screenLeaseId = headers.screenLeaseId;
    await withComputerScreenLock(id, async () => {
      const info = await container.inspect();
      const assigned = currentComputerScreens(
        computerScreens,
        computerScreenBoots,
        id,
        info.State?.StartedAt,
      );
      const index = assigned ? releaseAssignedScreen(assigned, screenId, screenLeaseId) : undefined;
      if (keepScreenWarm) {
        if (assigned && index !== undefined) {
          let controlReleased = false;
          try {
            const control = await runContainerCommand(container, [
              "bash",
              "-c",
              interactiveScreenCommand(false, undefined, screenPorts(index)),
            ]);
            controlReleased = control.code === 0;
          } catch {
            // If revocation is uncertain, full teardown is safer than retaining control.
          }
          if (controlReleased) {
            completeWarmReleasedScreen(assigned, screenId, index, Date.now());
          } else {
            await teardownReleasedScreen(assigned, screenId, index, () =>
              runContainerCommand(container, [
                "bash",
                "-c",
                stopExtraScreenCommand(index, screenId),
              ]),
            );
          }
        }
      } else {
        const stop = screenReleaseStopCommand(index, {
          hasRegistry: Boolean(assigned),
          cancelRunWork,
          screenId,
        });
        if (assigned && index !== undefined) {
          await teardownReleasedScreen(
            assigned,
            screenId,
            index,
            () => runContainerCommand(container, ["bash", "-c", stop]),
            { retainBrowser: !cancelRunWork },
          );
        } else if (stop) {
          const result = await runContainerCommand(container, ["bash", "-c", stop]);
          if (result.code !== 0) {
            throw new Error(result.stderr || "computer screen failed to stop");
          }
        }
      }
      // Ordinary release retains the browser's slot; cancellation can empty the registry.
      // Keep an emptied registry. A missing one means the supervisor lost track of the
      // container, and the next screen request then resets every desktop process in it.
    });
    return c.json({ ok: true });
  } catch (error) {
    if (error instanceof ComputerIdentityError)
      return c.json({ error: "invalid computer identity" }, 403);
    if (
      !containerFound &&
      error &&
      typeof error === "object" &&
      "statusCode" in error &&
      error.statusCode === 404
    )
      return c.json({ error: "computer not found" }, 404);
    const message = error instanceof Error ? error.message : String(error);
    logRequestFailure(error);
    return c.json({ error: message || "computer screen failed to stop" }, 500);
  }
});

const KILL_WAIT_ATTEMPTS = 30;
const KILL_WAIT_MS = 1_000;

/** A container too starved to exit when asked is killed, so a stop always ends it. */
async function stopOrKill(container: Docker.Container): Promise<void> {
  try {
    await container.stop();
  } catch (error) {
    await container.kill().catch(() => undefined);
    for (let attempt = 0; attempt < KILL_WAIT_ATTEMPTS; attempt += 1) {
      if (!(await container.inspect()).State.Running) return;
      await new Promise((resolve) => setTimeout(resolve, KILL_WAIT_MS));
    }
    throw error;
  }
}

/**
 * A governed computer's grants (governed-egress.ts). PUT replaces them all, so the control plane
 * can resend its whole policy after a restart; an empty list closes the computer off again.
 */
app.put("/computers/:id/egress", async (c) => {
  const id = c.req.param("id");
  const { botId, spaceId } = identityHeaders(c);
  if (computerEgressMode !== "governed")
    return c.json({ error: "egress is not governed on this host" }, 409);
  try {
    if (!botId) throw new ComputerIdentityError("missing computer identity");
    const { grants, revision } = EgressPolicySchema.parse(await c.req.json());
    // Under the bot's lifecycle lock, so a delete cannot clear the chain between this check and
    // the write, leaving a replacement to start with this policy.
    return await withBotLifecycleLock(botId, async () => {
      await managedContainer(id, botId, spaceId);
      return c.json(await setComputerEgress(botId, grants, revision));
    });
  } catch (error) {
    if (error instanceof z.ZodError) return c.json({ error: "invalid egress policy" }, 400);
    if (error instanceof ComputerIdentityError)
      return c.json({ error: "invalid computer identity" }, 403);
    if ((error as { statusCode?: number })?.statusCode === 404)
      return c.json({ error: "computer not found" }, 404);
    logRequestFailure(error);
    return c.json({ error: "egress policy failed to apply" }, 500);
  }
});

app.get("/computers/:id/egress", async (c) => {
  const id = c.req.param("id");
  const { botId, spaceId } = identityHeaders(c);
  if (computerEgressMode !== "governed")
    return c.json({ error: "egress is not governed on this host" }, 409);
  try {
    if (!botId) throw new ComputerIdentityError("missing computer identity");
    await managedContainer(id, botId, spaceId);
    return c.json(await readComputerEgress(botId));
  } catch (error) {
    if (error instanceof ComputerIdentityError)
      return c.json({ error: "invalid computer identity" }, 403);
    if ((error as { statusCode?: number })?.statusCode === 404)
      return c.json({ error: "computer not found" }, 404);
    logRequestFailure(error);
    return c.json({ error: "egress policy failed to read" }, 500);
  }
});

app.post("/computers/:id/stop", async (c) => {
  const id = c.req.param("id");
  const { botId, spaceId } = identityHeaders(c);
  try {
    const { container } = await managedContainer(id, botId, spaceId);
    // The caller gave up on what is running: the computer may be unable to run the checkpoint.
    const discardUnsaved = c.req.header("x-rakazo-discard-unsaved") === "1";
    if (discardUnsaved) {
      // A screen command on a stuck computer can hold the screen lock forever, so this stop
      // does not wait for it. Stopping the container ends that command and frees the lock.
      if ((await container.inspect()).State.Running) await stopOrKill(container);
      clearComputerScreenRegistry(computerScreens, computerScreenBoots, id);
    } else
      await withComputerScreenLock(id, async () => {
        const info = await container.inspect();
        if (info.State.Running) {
          try {
            // Every profile on the home volume, not only screens still held in memory.
            const checkpoint = await runContainerCommand(container, [
              "bash",
              "-c",
              quiesceBrowserProfilesCommand(),
            ]);
            if (checkpoint.code !== 0)
              throw new Error(checkpoint.stderr || "bot browsers failed to stop");
          } finally {
            // Failed profiles remain on the durable home for recovery after restart.
            await stopOrKill(container);
            clearComputerScreenRegistry(computerScreens, computerScreenBoots, id);
          }
        }
        clearComputerScreenRegistry(computerScreens, computerScreenBoots, id);
      });
    if (botId && screenNetworkMode !== "internal") {
      await reclaimComputerNetwork(container, botId).catch((error) => {
        getLogger().error("computer network reclaim failed", error);
      });
    }
    return c.json({ ok: true });
  } catch (error) {
    if (error instanceof ComputerIdentityError)
      return c.json({ error: "invalid computer identity" }, 403);
    if (error && typeof error === "object" && "statusCode" in error && error.statusCode === 404)
      return c.json({ error: "computer not found" }, 404);
    logRequestFailure(error);
    return c.json({ error: "computer failed to stop" }, 500);
  }
});

app.delete("/computers/:id", async (c) => {
  const id = c.req.param("id");
  const { botId, spaceId } = identityHeaders(c);
  try {
    if (!botId) throw new Error("missing computer identity");
    return await withBotLifecycleLock(botId, async () => {
      const found = await managedContainer(id, botId, spaceId).catch((error) => {
        // A container already gone still leaves the bot's network and chain to remove.
        if ((error as { statusCode?: number })?.statusCode === 404) return undefined;
        throw error;
      });
      // A late delete for a container since replaced must leave the replacement's network alone.
      if (!found && (await findBotContainer(botId, spaceId!)))
        return c.json({ error: "computer not found" }, 404);
      if (found) {
        await withComputerScreenLock(id, async () => {
          await found.container.remove({ force: true }).catch((error) => {
            // Already gone is deleted; any other failure may leave the computer running.
            if ((error as { statusCode?: number })?.statusCode !== 404) throw error;
          });
          clearComputerScreenRegistry(computerScreens, computerScreenBoots, id);
        });
      }
      if (screenNetworkMode !== "internal") {
        await removeBotNetwork(botId);
      }
      if (computerEgressMode === "governed") await removeComputerEgress(botId);
      // A volume home goes with its machine: a replacement starts from the saved workspace, which
      // would otherwise be laid over newer files, and a deleted bot leaves nothing on the host.
      if (computerHomes === "volume") {
        await docker
          .getVolume(computerHomeVolumeFor(botId))
          .remove()
          .catch((error) => {
            if ((error as { statusCode?: number })?.statusCode !== 404) throw error;
          });
      }
      return found ? c.json({ ok: true }) : c.json({ error: "computer not found" }, 404);
    });
  } catch (error) {
    if (error instanceof ComputerIdentityError)
      return c.json({ error: "invalid computer identity" }, 403);
    if ((error as { statusCode?: number })?.statusCode === 404)
      return c.json({ error: "computer not found" }, 404);
    logRequestFailure(error);
    return c.json({ error: "computer failed to delete" }, 500);
  }
});
