import { createInterface } from "node:readline";
import { abortableDelay, retry, retryDelayMs } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import type Docker from "dockerode";
import {
  ADDRESS_POOL_EXHAUSTED_MESSAGE,
  COMPUTER_NETWORK_PREFIX,
  computerBridgeNameFor,
  computerNetworkCreateOptions,
  computerNetworkNameFor,
  computerNetworkNamesForCleanup,
  computerNetworkOwnerFor,
  containerNameFor,
  containerNetworkName,
  isAddressPoolExhausted,
  isIpv6NetworkUnavailable,
  legacyNetworkOwnedSolelyBy,
  screenPeerNetworkConnectOptions,
} from "./computer-spec.js";
import { freeComputerSubnet } from "./computer-subnets.js";
import {
  computerSubnets,
  dataDir,
  docker,
  inspectSupervisorContainer,
  screenNetworkMode,
  supervisorInfo,
} from "./context.js";
import { computerEgressMode } from "./egress.js";
import { withBotLifecycleLock } from "./locks.js";
import { withKeyedLock } from "./supervisor-logic.js";

let dockerApiVersion: string | undefined;
// Control and observe address the computer on its own network. A recreated
// supervisor container comes back on the Compose network only, and screen setup
// (publishedScreenUrl) may never run again for an already-running computer, so
// rejoin here before every use. Idempotent: one network inspect when attached.
export async function rejoinComputerNetwork(info: Docker.ContainerInspectInfo) {
  if (screenNetworkMode !== "isolated") return;
  const runtime = supervisorInfo ?? (await inspectSupervisorContainer());
  const networkName = containerNetworkName(info);
  if (runtime && networkName) await connectComposeScreenPeers(networkName, runtime);
}

// Each bot's computer gets its own Docker network so containers cannot reach
// one another (Docker's default "bridge" network allows any container to
// dial any other container's exposed ports, which would let one bot's
// computer reach another bot's desktop/VNC endpoint with no authentication).
export function computerNetworkName(botId: string, info: Docker.ContainerInspectInfo | undefined) {
  if (screenNetworkMode === "internal") {
    // The supervisor itself runs in this shared network in that topology and
    // needs to address child containers by their in-network IP, so children
    // stay on the supervisor's network rather than an isolated one.
    return info ? Object.keys(info.NetworkSettings.Networks)[0] : undefined;
  }
  if (screenNetworkMode === "isolated" && !info) {
    throw new Error("isolated Compose screens require a containerized supervisor");
  }
  return computerNetworkNameFor(botId);
}

function composeWebLabels(info: Docker.ContainerInspectInfo) {
  const project = info.Config.Labels?.["com.docker.compose.project"];
  return project
    ? [`com.docker.compose.project=${project}`, "com.docker.compose.service=web"]
    : undefined;
}

async function composeWebPeerIds(info: Docker.ContainerInspectInfo) {
  const label = composeWebLabels(info);
  if (!label) return new Set<string>();
  const webContainers = await docker.listContainers({ all: true, filters: { label } });
  return new Set(webContainers.map((container) => container.Id));
}

// Docker Desktop publishes the web port to the address the web container has
// when it starts, which can be its address on a computer network it is still
// attached to. Removing that network later leaves the published port dead
// (#8115). So the web container never keeps computer networks across a start:
// it leaves them, restarts once, and then rejoins the networks of computers
// that are still running, so open screens keep their route.
//
// A repair, a screen join, and network cleanup each hold this lock while they
// change a web container's attachments, so none of them acts on a state that
// another one is changing.
const webPeerLocks = new Map<string, Promise<unknown>>();
// Starts (State.StartedAt) known to have begun on no computer network: the
// restarts that repairs make, and starts a repair found already clean. A start
// event for one of them does nothing, even if a screen joined meanwhile.
const cleanWebPeerStarts = new Map<string, string>();
// Starts left without their computer networks but not yet replaced by a restart,
// with the networks they left. Nothing else shows that they still need one once
// the last attachment is gone.
const pendingWebPeerRestarts = new Map<string, { started: string; networks: string[] }>();
// Set while a watcher is subscribed: ends the subscription, so that its next
// subscription rescans the web containers and retries a failed restart.
let rescanWebPeers: ((error: unknown) => void) | undefined;

export function restartWebPeerOffComputerNetworks(containerId: string) {
  return withKeyedLock(webPeerLocks, containerId, () =>
    moveWebPeerOffComputerNetworks(containerId),
  );
}

// Callers hold the web peer lock. A failure asks the watcher to rescan, which
// retries it, because no new start event may come.
async function moveWebPeerOffComputerNetworks(containerId: string) {
  try {
    await moveStartOffComputerNetworks(containerId);
  } catch (error) {
    rescanWebPeers?.(error);
    throw error;
  }
}

async function moveStartOffComputerNetworks(containerId: string) {
  const container = docker.getContainer(containerId);
  const info = await container.inspect().catch((error) => {
    if ((error as { statusCode?: number })?.statusCode !== 404) throw error;
    return undefined;
  });
  const started = info?.State.StartedAt;
  // A stopped container's next start brings its own start event.
  if (!info?.State.Running || started === undefined) {
    pendingWebPeerRestarts.delete(containerId);
    cleanWebPeerStarts.delete(containerId);
    return;
  }
  if (pendingWebPeerRestarts.get(containerId)?.started !== started) {
    pendingWebPeerRestarts.delete(containerId);
    if (cleanWebPeerStarts.get(containerId) === started) return;
  }
  const pending = pendingWebPeerRestarts.get(containerId);
  const computerNetworks = await computerNetworksOf(info);
  if (computerNetworks.length === 0 && !pending) {
    cleanWebPeerStarts.set(containerId, started);
    return;
  }
  const networks = [...new Set([...(pending?.networks ?? []), ...computerNetworks])];
  pendingWebPeerRestarts.set(containerId, { started, networks });
  for (const name of computerNetworks) {
    await docker.getNetwork(name).disconnect({ Container: containerId }).catch(ignoreNotConnected);
  }
  await container.restart();
  pendingWebPeerRestarts.delete(containerId);
  const restarted = await container.inspect();
  cleanWebPeerStarts.set(containerId, restarted.State.StartedAt);
  await rejoinRunningComputerNetworks(containerId, networks);
}

// An open screen keeps its URL across the restart, and the browser waits out the
// proxy's 502 without asking for a new URL, so no screen join would bring the
// route back. A computer that stopped meanwhile gets its route on its next screen.
async function rejoinRunningComputerNetworks(containerId: string, networks: string[]) {
  for (const name of networks) {
    try {
      const computers = await docker.listContainers({
        filters: { network: [name], label: ["rakazo.botId"] },
      });
      if (computers.length === 0) continue;
      await docker
        .getNetwork(name)
        .connect(screenPeerNetworkConnectOptions(containerId, await screenPeerApiVersion()))
        .catch((error) => {
          if (!/already exists|already connected/i.test(String(error))) throw error;
        });
    } catch (error) {
      getLogger().error("web container network rejoin failed", error);
    }
  }
}

// Only networks that the supervisor created for a computer carry its labels. A
// Compose network can also have a name with the computer prefix, from a custom
// project name, and the web container needs that network to reach the API.
async function computerNetworksOf(info: Docker.ContainerInspectInfo) {
  const candidates = Object.keys(info.NetworkSettings.Networks ?? {}).filter((name) =>
    name.startsWith(COMPUTER_NETWORK_PREFIX),
  );
  const networks = await Promise.all(candidates.map((name) => inspectNetworkIfPresent(name)));
  return candidates.filter((_, index) => networks[index]?.Labels?.["rakazo.botId"]);
}

// Follows web container starts until Docker ends the stream. Each subscription
// first checks the running web containers, which covers starts while no
// supervisor was watching (a host or daemon restart) and restarts that failed.
export async function followWebPeerStarts(label: string[]) {
  const events = await docker.getEvents({
    filters: { type: ["container"], event: ["start"], label },
  });
  const stream = events as NodeJS.ReadableStream & { destroy(error?: Error): void };
  // Nothing reads the stream during the scan, and an error without a listener
  // would crash the supervisor.
  let failure: unknown;
  stream.on("error", (error) => {
    failure = error;
  });
  const rescan = (error: unknown) =>
    stream.destroy(error instanceof Error ? error : new Error(String(error)));
  rescanWebPeers = rescan;
  const correct = (containerId: string) =>
    restartWebPeerOffComputerNetworks(containerId).catch((error) => {
      getLogger().error("web container network repair failed", error);
    });
  try {
    const running = await docker.listContainers({ filters: { label } });
    await Promise.all(running.map((container) => correct(container.Id)));
    if (failure) throw failure;
    for await (const line of createInterface({ input: events })) {
      const containerId = (JSON.parse(line) as { Actor?: { ID?: string } }).Actor?.ID;
      if (containerId) void correct(containerId);
    }
  } finally {
    if (rescanWebPeers === rescan) rescanWebPeers = undefined;
    stream.destroy();
  }
}

export async function watchWebPeerStarts() {
  if (screenNetworkMode !== "isolated") return;
  for (;;) {
    // inspectSupervisorContainer returns nothing when Docker fails, so only a
    // supervisor that is no container, or not from Compose, stops the watch.
    const runtime = supervisorInfo ?? (await inspectSupervisorContainer());
    if (!runtime && !process.env.HOSTNAME) return;
    const label = runtime && composeWebLabels(runtime);
    if (runtime && !label) return;
    const watch = label
      ? followWebPeerStarts(label)
      : Promise.reject(new Error("could not inspect the supervisor container"));
    const error = await watch.then(
      () => undefined,
      (failure: unknown) => failure,
    );
    if (error) getLogger().error("web container start watch failed", error);
    await abortableDelay(retryDelayMs(error, 5_000));
  }
}

export async function connectComposeScreenPeers(
  networkName: string,
  info: Docker.ContainerInspectInfo,
) {
  const webIds = await composeWebPeerIds(info);
  // A repair in progress can still detach a web container from this network,
  // so wait for it before checking which peers are connected.
  await Promise.all([...webIds].map((containerId) => webPeerLocks.get(containerId)));
  const network = docker.getNetwork(networkName);
  const networkInfo = await network.inspect();
  const connectedIds = new Set(Object.keys(networkInfo.Containers ?? {}));
  const missingPeerIds = [info.Id, ...webIds].filter(
    (containerId) => !connectedIds.has(containerId),
  );
  if (missingPeerIds.length === 0) return;
  const apiVersion = await screenPeerApiVersion();
  const join = (containerId: string) =>
    network.connect(screenPeerNetworkConnectOptions(containerId, apiVersion)).catch((error) => {
      if (!/already exists|already connected/i.test(String(error))) throw error;
    });
  await Promise.all(
    missingPeerIds.map((containerId) =>
      webIds.has(containerId)
        ? withKeyedLock(webPeerLocks, containerId, () => join(containerId))
        : join(containerId),
    ),
  );
}

async function screenPeerApiVersion() {
  if (dockerApiVersion) return dockerApiVersion;
  try {
    dockerApiVersion = (await docker.version()).ApiVersion;
    return dockerApiVersion;
  } catch {
    // Version discovery is optional: preserve legacy connectivity and retry
    // discovery on a later join rather than caching a transient failure.
    return "";
  }
}

// A missing network is undefined; transient inspect failures must surface
// instead of force-replacing a healthy computer.
export async function inspectNetworkIfPresent(name: string) {
  return docker
    .getNetwork(name)
    .inspect()
    .catch((error) => {
      const status = (error as { statusCode?: number })?.statusCode;
      if (status === 404 || /no such network|not found/i.test(String(error))) return undefined;
      throw error;
    });
}

function ignoreNotConnected(error: unknown) {
  const status = (error as { statusCode?: number })?.statusCode;
  if (status !== 404 && !/not connected|not found|no such/i.test(String(error))) throw error;
}

// Rejoins a stopped computer to its network, recreating the network if a stop
// gave it back. Docker errors surface like any provision failure, so a brief
// outage cannot cost the computer its container. False means Docker refuses to
// attach this container, and the caller replaces it instead.
export async function reconnectBotComputer(
  container: Docker.Container,
  botId: string,
  owner: string,
  staleEndpoint: boolean,
) {
  await ensureBotNetwork(botId, owner);
  const network = docker.getNetwork(computerNetworkNameFor(botId));
  if (staleEndpoint) {
    // Anything but already gone fails the provision: a stale endpoint left in
    // place would make the connect below look unattachable.
    await network.disconnect({ Container: container.id, Force: true }).catch(ignoreNotConnected);
  }
  return network.connect({ Container: container.id }).then(
    () => true,
    (error) => {
      // A leftover or conflicting endpoint, which a retry would not clear.
      const status = (error as { statusCode?: number })?.statusCode;
      const unattachable =
        status === 404 ||
        status === 409 ||
        /not found|no such|already exists|already connected/i.test(String(error));
      if (!unattachable) throw error;
      getLogger().error("computer network reconnect failed", error);
      return false;
    },
  );
}

/**
 * Startup cleanup for networks whose computer is gone, e.g. removed by hand.
 * Other installs can share this Docker host and name their networks the same
 * way, so only networks carrying this install's owner label are considered;
 * unlabeled networks from older supervisors are left alone.
 */
export async function reclaimIdleComputerNetworks() {
  if (screenNetworkMode === "internal") return;
  const runtime = await inspectSupervisorContainer();
  const owner = computerNetworkOwnerFor(dataDir, runtime);
  const networks = await docker.listNetworks({
    filters: { label: [`rakazo.computerOwner=${owner}`] },
  });
  for (const { Name, Labels } of networks) {
    const botId = Labels?.["rakazo.botId"];
    if (!botId || Name !== computerNetworkNameFor(botId)) continue;
    await withBotLifecycleLock(botId, () => removeUnusedComputerNetwork(Name)).catch((error) => {
      getLogger().error("computer network reclaim failed", error);
    });
  }
}

// The supervisor and Compose web proxy join isolated computer networks to reach
// screens and rejoin lazily, so they do not keep a network in use.
async function screenPeers() {
  const runtime = screenNetworkMode === "isolated" ? await inspectSupervisorContainer() : undefined;
  const webIds = runtime ? await composeWebPeerIds(runtime) : new Set<string>();
  return { peerIds: new Set(runtime ? [runtime.Id, ...webIds] : []), webIds };
}

// Removes a computer network used by nothing but screen peers and, when given,
// its stopped computer. Network inspect lists only running containers, so the
// users are listed by network: a stopped container left referencing a removed
// network cannot start again. Each user is disconnected first, and a failed
// disconnect keeps the network for the same reason. A web container that may
// have started on this network is restarted off it first, like a repair does,
// because leaving the network would hide that its port needs republishing. A
// restart that fails after the repair detached it stays owed, and the watcher
// retries it, so the network can still go.
export async function removeUnusedComputerNetwork(name: string, computerId?: string) {
  const users = await docker.listContainers({ all: true, filters: { network: [name] } });
  const { peerIds, webIds } = await screenPeers();
  if (users.some((user) => user.Id !== computerId && !peerIds.has(user.Id))) return;
  const network = docker.getNetwork(name);
  // The computer goes first: it must be able to rejoin when it resumes.
  users.sort((a, b) => Number(b.Id === computerId) - Number(a.Id === computerId));
  for (const user of users) {
    // A web repair can have detached the user already.
    const disconnect = () => network.disconnect({ Container: user.Id }).catch(ignoreNotConnected);
    if (!webIds.has(user.Id)) {
      await disconnect();
      continue;
    }
    await withKeyedLock(webPeerLocks, user.Id, async () => {
      await moveWebPeerOffComputerNetworks(user.Id).catch((error) => {
        if (!pendingWebPeerRestarts.has(user.Id)) throw error;
        getLogger().error("web container network repair failed", error);
      });
      await disconnect();
    });
  }
  // Docker refuses while an endpoint is active, e.g. a peer that rejoined meanwhile.
  await network.remove().catch((error) => {
    if (!/active endpoints/i.test(String(error))) throw error;
  });
}

// Caller holds the bot lifecycle lock so a provision cannot resume the computer
// while we return its subnet to Docker. Resume reconnects it on demand.
export async function reclaimComputerNetwork(container: Docker.Container, botId: string) {
  const name = computerNetworkNameFor(botId);
  const computer = await container.inspect();
  if (computer.State.Running || !(await inspectNetworkIfPresent(name))) return;
  await removeUnusedComputerNetwork(name, computer.Id);
}

export async function ensureBotNetwork(botId: string, owner: string) {
  const ensure = (ipv6: boolean) =>
    createComputerNetwork((subnet) =>
      computerNetworkCreateOptions(botId, owner, computerEgressMode, ipv6, subnet),
    ).catch(async (error) => {
      // Existing networks and concurrent provision requests are both safe.
      if (!/already exists/i.test(String(error))) throw error;
      if (computerEgressMode === "restricted") {
        await rekeyRestrictedBotNetwork(computerNetworkNameFor(botId), botId, owner);
      }
    });
  return ensure(true).catch(async (error) => {
    // A daemon that cannot create the dual-stack network (Docker 26, Docker-in-Docker
    // without ip6_tables, IPv6 off in the kernel) still gets a plain IPv4 one.
    // Transient errors are left to surface, so the next start retries with IPv6.
    if (!isIpv6NetworkUnavailable(error)) throw error;
    getLogger().warn("computer network without IPv6, using IPv4 only", {
      error: String(error),
    });
    // The fallback's network handle must reach the caller: the provision rollback
    // removes the network it created when a later step fails.
    return ensure(false);
  });
}

// Docker's default-pool allocator races when two networks are created at once,
// even when pools still have room. Serialize creates across bots in this supervisor.
const computerNetworkCreateLocks = new Map<string, Promise<unknown>>();

// Docker's default address pools hold about 31 networks for the whole host. Once other
// projects or computers have used them up, the computer network takes a subnet the
// supervisor picks from SANDBOX_COMPUTER_SUBNETS.
async function createComputerNetwork(options: (subnet?: string) => Docker.NetworkCreateOptions) {
  return withKeyedLock(computerNetworkCreateLocks, "computer-network", async () => {
    try {
      // Another process on the host can still race the allocator; retry that overlap
      // instead of treating it as pool exhaustion.
      return await retry(() => docker.createNetwork(options()), {
        attempts: 5,
        delayMs: 0,
        retryable: (error) => /pool overlaps/i.test(String(error)),
      });
    } catch (error) {
      if (!isAddressPoolExhausted(error)) throw error;
    }
    // A concurrent provision can take the same subnet first; Docker refuses the overlap
    // and the next try picks again.
    return retry(
      async () => {
        const networks = await docker.listNetworks();
        const used = networks.flatMap(
          (network) => network.IPAM?.Config?.flatMap((config) => config.Subnet ?? []) ?? [],
        );
        const subnet = freeComputerSubnet(computerSubnets, used);
        if (!subnet) throw new Error(ADDRESS_POOL_EXHAUSTED_MESSAGE);
        return docker.createNetwork(options(subnet));
      },
      { attempts: 5, delayMs: 0, retryable: (error) => /overlap/i.test(String(error)) },
    );
  });
}

// A network created before SANDBOX_COMPUTER_EGRESS=restricted has a generic br-*
// bridge the host ruleset does not match. Recreate it with the named bridge: the
// callers attach the computer afterwards (the create path replaces it, a resume
// reconnects it), and supervisor/web screen peers rejoin lazily via
// connectComposeScreenPeers.
async function rekeyRestrictedBotNetwork(name: string, botId: string, owner: string) {
  const expectedBridge = computerBridgeNameFor(botId);
  const inspect = () =>
    docker
      .getNetwork(name)
      .inspect()
      .catch(() => undefined);
  const hasNamedBridge = (info: Docker.NetworkInspectInfo | undefined) =>
    info?.Options?.["com.docker.network.bridge.name"] === expectedBridge;
  const info = await inspect();
  if (info && !hasNamedBridge(info)) {
    const network = docker.getNetwork(name);
    const containerIds = Object.keys(info.Containers ?? {});
    for (const containerId of containerIds) {
      await network.disconnect({ Container: containerId, Force: true }).catch(() => undefined);
    }
    const removed = await network.remove().then(
      () => true,
      () => false,
    );
    // Fail closed. This bridge is outside the host ruleset, so reconnecting
    // would restore access to the host, private networks, and metadata.
    // Stop this bot's containers in case disconnect left one running there.
    if (!removed) {
      await stopBotContainers(containerIds, botId);
      throw new Error(`cannot restrict egress: failed to replace unrestricted network ${name}`);
    }
  }
  if (!info || !hasNamedBridge(info)) {
    // Restricted networks are IPv4-only (see computerNetworkCreateOptions), so
    // no IPv6 fallback is needed here.
    await createComputerNetwork((subnet) =>
      computerNetworkCreateOptions(botId, owner, "restricted", false, subnet),
    ).catch((error) => {
      if (!/already exists/i.test(String(error))) throw error;
    });
  }
  if (!hasNamedBridge(await inspect())) {
    throw new Error(`cannot restrict egress: network ${name} is missing the named bridge`);
  }
}

async function stopContainer(container: Docker.Container) {
  await container.stop({ t: 1 }).catch(async () => {
    await container.kill().catch(() => undefined);
  });
}

async function stopBotContainers(containerIds: string[], botId: string) {
  const stoppedIds = new Set<string>();
  await Promise.all(
    containerIds.map(async (containerId) => {
      const container = docker.getContainer(containerId);
      const inspected = await container.inspect().catch(() => undefined);
      // A failed inspect is not proof this endpoint belongs to someone else.
      // Only a successful inspect of a different bot may skip the stop.
      if (inspected && inspected.Config.Labels?.["rakazo.botId"] !== botId) return;
      if (!inspected) return;
      await stopContainer(container);
      stoppedIds.add(containerId);
      if (inspected.Id) stoppedIds.add(inspected.Id);
    }),
  );
  // The computer's name does not depend on reading the endpoint. Stop it even
  // when inspect failed, so a failed disconnect cannot leave it running.
  const named = docker.getContainer(containerNameFor(botId));
  const namedInfo = await named.inspect().catch(() => undefined);
  if (namedInfo?.Id && stoppedIds.has(namedInfo.Id)) return;
  await stopContainer(named);
}

export async function removeBotNetwork(botId: string) {
  const currentName = computerNetworkNameFor(botId);
  for (const name of computerNetworkNamesForCleanup(botId)) {
    const network = docker.getNetwork(name);
    const info = await network.inspect().catch(() => undefined);
    if (!info) continue;
    if (name === currentName) {
      // Stopped screen peers must be disconnected too, or they cannot start again.
      await removeUnusedComputerNetwork(name).catch((error) => {
        getLogger().error("computer network reclaim failed", error);
      });
      continue;
    }
    const owners: Array<string | undefined> = [];
    for (const containerId of Object.keys(info.Containers ?? {})) {
      const labels =
        (
          await docker
            .getContainer(containerId)
            .inspect()
            .catch(() => undefined)
        )?.Config.Labels ?? {};
      const owner = labels["rakazo.botId"];
      owners.push(owner);
      if (owner === botId) {
        await network.disconnect({ Container: containerId, Force: true }).catch(() => undefined);
      }
    }
    if (!legacyNetworkOwnedSolelyBy(botId, owners)) continue;
    const remaining = await network.inspect().catch(() => undefined);
    for (const containerId of Object.keys(remaining?.Containers ?? {})) {
      await network.disconnect({ Container: containerId, Force: true }).catch(() => undefined);
    }
    await network.remove().catch(() => undefined);
  }
}
