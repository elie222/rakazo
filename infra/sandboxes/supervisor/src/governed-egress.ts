import { Resolver } from "node:dns/promises";
import type { EgressGrant } from "@rakazo/contracts";
import { isDocumentationAddress, isNonPublicAddress } from "@rakazo/contracts";
import { getLogger } from "@rakazo/logging";
import type Docker from "dockerode";
import { computerBridgeNameFor } from "./computer-spec.js";
import { computerDns, docker } from "./context.js";
import { execContainerCommand } from "./exec.js";
import {
  computerChainFor,
  computerChainRules,
  GOVERNED_CHAIN,
  GOVERNED_INPUT_CHAIN,
  governedBaseRules,
  governedBaseRulesV6,
  listedComputerChains,
  policyNames,
} from "./governed-egress-rules.js";

/**
 * Applies governed-egress rules on this host. The supervisor holds the Docker socket, which is
 * already equivalent to root on the host, but not the host's network namespace or NET_ADMIN:
 * those belong to a small gate container (label rakazo.egressGate=true) on the host network,
 * which only ever runs iptables commands the supervisor sends it.
 */

const EGRESS_GATE_LABEL = "rakazo.egressGate=true";
const REFRESH_MS = 60_000;
const GATE_TIMEOUT_MS = 30_000;

interface ComputerPolicy {
  grants: EgressGrant[];
  resolved: Map<string, string[]>;
}

const policies = new Map<string, ComputerPolicy>();
/** The newest policy revision applied per computer since this process started. */
const revisions = new Map<string, number>();
let gateChain = Promise.resolve();

/** One rule change at a time: each rebuilds a chain from the state the previous one left. */
function serialized<T>(work: () => Promise<T>): Promise<T> {
  const next = gateChain.then(work, work);
  gateChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function egressGate(): Promise<Docker.Container> {
  const [gate] = await docker.listContainers({ filters: { label: [EGRESS_GATE_LABEL] } });
  if (!gate) {
    throw new Error(
      "governed egress needs the egress gate container (label rakazo.egressGate=true) running on this host",
    );
  }
  return docker.getContainer(gate.Id);
}

async function gateCommand(argv: string[], stdin?: string) {
  const result = await execContainerCommand(await egressGate(), argv, {
    workingDir: "/",
    env: ["PATH=/usr/sbin:/usr/bin:/sbin:/bin"],
    timeoutMs: GATE_TIMEOUT_MS,
    ...(stdin === undefined ? {} : { stdin, signal: AbortSignal.timeout(GATE_TIMEOUT_MS) }),
  });
  if (result.code !== 0) {
    throw new Error(`egress gate: ${argv[0]} failed: ${result.stderr.trim() || result.stdout}`);
  }
  return result.stdout;
}

/**
 * Feeds rules to iptables-restore without flushing anything they do not declare. They go over
 * stdin, which the exec leaves open, so `head -c` hands restore exactly these bytes and an end.
 */
function restore(rules: string, family: "4" | "6" = "4") {
  const binary = family === "4" ? "iptables-restore" : "ip6tables-restore";
  const bytes = Buffer.byteLength(rules);
  return gateCommand(["sh", "-c", `head -c ${bytes} | ${binary} -w 5 --noflush`], rules);
}

async function computerChains() {
  return listedComputerChains(await gateCommand(["iptables", "-w", "5", "-S"]));
}

/**
 * Puts the jump first in the chain. A rule another tool inserted above it would decide packets
 * before the bots' policy does, so a jump that is present but not first is moved back to the top.
 */
async function ensureJump(table: "iptables" | "ip6tables", chain: string, target: string) {
  const jump = `-A ${chain} -j ${target}`;
  const rules = (await gateCommand([table, "-w", "5", "-S", chain]))
    .split("\n")
    .filter((line) => line.startsWith("-A "));
  if (rules[0] === jump) return;
  for (const _ of rules.filter((line) => line === jump))
    await gateCommand([table, "-w", "5", "-D", chain, "-j", target]);
  await gateCommand([table, "-w", "5", "-I", chain, "1", "-j", target]);
}

async function writeBase(chains: readonly string[]) {
  await restore(governedBaseRules(chains));
  await ensureJump("iptables", "DOCKER-USER", GOVERNED_CHAIN);
  await ensureJump("iptables", "INPUT", GOVERNED_INPUT_CHAIN);
}

let baseReady: Promise<void> | undefined;

/**
 * Installs the base chains and their jumps. Until this has succeeded no governed computer
 * starts, so a computer never runs on a host without the default deny.
 */
export function ensureGovernedBase() {
  baseReady ??= serialized(async () => {
    await writeBase(await computerChains());
    try {
      await restore(governedBaseRulesV6(), "6");
      await ensureJump("ip6tables", "DOCKER-USER", GOVERNED_CHAIN);
    } catch (error) {
      // Governed networks have no IPv6, so a host without ip6tables loses nothing.
      getLogger().warn("governed egress: IPv6 rules not installed", { error: String(error) });
    }
    getLogger().info("governed egress base rules installed");
  }).catch((error) => {
    baseReady = undefined;
    throw error;
  });
  return baseReady;
}

/** Names resolve through the computers' own servers, so the chain holds the addresses they get. */
const resolver = new Resolver({ timeout: 5_000, tries: 2 });
if (computerDns?.length) resolver.setServers(computerDns);

async function resolveNames(names: readonly string[], previous?: Map<string, string[]>) {
  const resolved = new Map<string, string[]>();
  await Promise.all(
    names.map(async (name) => {
      try {
        const answers = await resolver.resolve4(name);
        // An approved name opens the internet only: whoever runs its DNS cannot point it at
        // this host, its network or a metadata service. Those take an address destination.
        const reachable = answers.filter(
          (address) => !isNonPublicAddress(address) && !isDocumentationAddress(address),
        );
        if (reachable.length < answers.length)
          getLogger().warn("governed egress: name resolved to a non-public address", { name });
        resolved.set(name, [...new Set(reachable)].sort());
      } catch (error) {
        // A resolver that could not answer keeps what the name last resolved to; one that said
        // the name or its addresses are gone closes them.
        const gone = ["ENOTFOUND", "ENODATA"].includes((error as { code?: string }).code ?? "");
        const kept = gone ? undefined : previous?.get(name);
        if (kept) resolved.set(name, kept);
        getLogger().warn("governed egress: name did not resolve", { name, error: String(error) });
      }
    }),
  );
  return resolved;
}

async function writeComputerChain(botId: string, policy: ComputerPolicy) {
  const bridge = computerBridgeNameFor(botId);
  const chain = computerChainFor(bridge);
  const rules = computerChainRules(bridge, policy.grants, policy.resolved, computerDns ?? []);
  await restore(rules.restore);
  const chains = await computerChains();
  if (!chains.includes(chain)) throw new Error(`egress chain ${chain} was not created`);
  await writeBase(chains);
  return { bridge, chain, grants: rules.grants };
}

/**
 * Makes sure a computer's chain and the base jumps exist before it starts. A chain left from
 * before (the computer resuming) keeps its grants; a new one denies everything.
 */
export function ensureComputerEgressChain(botId: string) {
  return serialized(async () => {
    const chain = computerChainFor(computerBridgeNameFor(botId));
    const chains = await computerChains();
    if (chains.includes(chain)) await writeBase(chains);
    else
      await writeComputerChain(botId, policies.get(botId) ?? { grants: [], resolved: new Map() });
  });
}

/**
 * Replaces a computer's grants with these, resolving any names now. A policy older than one
 * already applied changes nothing: it was read before a change the newer one carries.
 */
export function setComputerEgress(botId: string, grants: EgressGrant[], revision?: number) {
  return serialized(async () => {
    const bridge = computerBridgeNameFor(botId);
    const newest = revisions.get(botId);
    // Revisions only grow: one no newer than the last applied was read before it.
    if (revision !== undefined && newest !== undefined && revision <= newest)
      return { bridge, chain: computerChainFor(bridge), grants: [], stale: true };
    if (revision !== undefined) revisions.set(botId, revision);
    const live = grants.filter((grant) => Date.parse(grant.expiresAt) > Date.now());
    const policy = {
      grants: live,
      resolved: await resolveNames(policyNames(live), policies.get(botId)?.resolved),
    };
    const applied = await writeComputerChain(botId, policy);
    if (live.length) policies.set(botId, policy);
    else policies.delete(botId);
    getLogger().info("governed egress applied", {
      "bot.id": botId,
      chain: applied.chain,
      grants: applied.grants.length,
    });
    return applied;
  });
}

/** What the host enforces for a computer now, read back from the kernel's rules. */
export function readComputerEgress(botId: string) {
  return serialized(async () => {
    const bridge = computerBridgeNameFor(botId);
    const chain = computerChainFor(bridge);
    const present = (await computerChains()).includes(chain);
    const rules = present
      ? (await gateCommand(["iptables", "-w", "5", "-S", chain]))
          .split("\n")
          .filter((line) => line.startsWith("-A "))
      : [];
    return {
      bridge,
      chain,
      present,
      rules,
      grants: policies.get(botId)?.grants ?? [],
    };
  });
}

/** Removes a deleted computer's chain and its jump. */
export function removeComputerEgress(botId: string) {
  return serialized(async () => {
    policies.delete(botId);
    revisions.delete(botId);
    const chain = computerChainFor(computerBridgeNameFor(botId));
    const chains = await computerChains();
    if (!chains.includes(chain)) return;
    await writeBase(chains.filter((name) => name !== chain));
    await gateCommand(["iptables", "-w", "5", "-F", chain]);
    await gateCommand(["iptables", "-w", "5", "-X", chain]);
  });
}

/** Re-resolves a computer's names, rewriting its chain only if they moved or grants ended. */
async function refreshComputerEgress(botId: string) {
  const policy = policies.get(botId);
  if (!policy) return;
  const live = policy.grants.filter((grant) => Date.parse(grant.expiresAt) > Date.now());
  const names = policyNames(live);
  // Resolved outside the queue, so a slow resolver never holds up another computer's revocation.
  const resolved = names.length ? await resolveNames(names, policy.resolved) : policy.resolved;
  return serialized(async () => {
    // Replaced meanwhile: the new policy was resolved when it was applied.
    if (policies.get(botId) !== policy) return;
    const moved = names.some(
      (name) => (resolved.get(name) ?? []).join() !== (policy.resolved.get(name) ?? []).join(),
    );
    if (live.length === policy.grants.length && !moved) return;
    await writeComputerChain(botId, { grants: live, resolved });
    if (live.length) policies.set(botId, { grants: live, resolved });
    else policies.delete(botId);
  });
}

/**
 * Every minute: put back the base jumps if something on the host (a firewall reload) removed
 * them, so computers never fall back to Docker's open forwarding, and re-resolve names in live
 * grants so a destination whose addresses move stays reachable.
 */
export function watchGovernedEgress() {
  let refreshing = false;
  const timer = setInterval(() => {
    void serialized(async () => writeBase(await computerChains())).catch((error) =>
      getLogger().error("governed egress: base rules could not be checked", { error }),
    );
    // One pass at a time: passes slower than the interval are skipped, never queued up.
    if (refreshing) return;
    refreshing = true;
    void Promise.allSettled(
      [...policies.keys()].map((botId) =>
        refreshComputerEgress(botId).catch((error) =>
          getLogger().error("governed egress refresh failed", { "bot.id": botId, error }),
        ),
      ),
    ).finally(() => {
      refreshing = false;
    });
  }, REFRESH_MS);
  timer.unref();
}
