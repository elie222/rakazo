import { lookup } from "node:dns/promises";
import type { EgressGrant } from "@rakazo/contracts";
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

export const EGRESS_GATE_LABEL = "rakazo.egressGate=true";
const NAME_REFRESH_MS = 60_000;

interface ComputerPolicy {
  grants: EgressGrant[];
  resolved: Map<string, string[]>;
}

const policies = new Map<string, ComputerPolicy>();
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

async function gateCommand(argv: string[], env: string[] = []) {
  const result = await execContainerCommand(await egressGate(), argv, {
    workingDir: "/",
    env: ["PATH=/usr/sbin:/usr/bin:/sbin:/bin", ...env],
  });
  if (result.code !== 0) {
    throw new Error(`egress gate: ${argv[0]} failed: ${result.stderr.trim() || result.stdout}`);
  }
  return result.stdout;
}

/** Feeds rules to iptables-restore without flushing anything they do not declare. */
function restore(rules: string, family: "4" | "6" = "4") {
  const binary = family === "4" ? "iptables-restore" : "ip6tables-restore";
  return gateCommand(
    ["sh", "-c", `printf '%s' "$RULES" | ${binary} -w 5 --noflush`],
    [`RULES=${rules}`],
  );
}

async function computerChains() {
  return listedComputerChains(await gateCommand(["iptables", "-w", "5", "-S"]));
}

async function ensureJump(table: "iptables" | "ip6tables", chain: string, target: string) {
  const present = await gateCommand([table, "-w", "5", "-C", chain, "-j", target]).then(
    () => true,
    () => false,
  );
  if (!present) await gateCommand([table, "-w", "5", "-I", chain, "1", "-j", target]);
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

async function resolveNames(names: readonly string[], previous?: Map<string, string[]>) {
  const resolved = new Map<string, string[]>();
  await Promise.all(
    names.map(async (name) => {
      try {
        const answers = await lookup(name, { all: true, family: 4 });
        resolved.set(name, [...new Set(answers.map((answer) => answer.address))].sort());
      } catch (error) {
        // A failed refresh keeps what the name last resolved to rather than cutting it off.
        const kept = previous?.get(name);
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
 * Makes sure a computer's chain exists before it starts. A chain left from before (the computer
 * resuming) keeps its grants; a new one denies everything.
 */
export function ensureComputerEgressChain(botId: string) {
  return serialized(async () => {
    const chain = computerChainFor(computerBridgeNameFor(botId));
    if ((await computerChains()).includes(chain)) return;
    await writeComputerChain(botId, policies.get(botId) ?? { grants: [], resolved: new Map() });
  });
}

/** Replaces a computer's grants with these, resolving any names now. */
export function setComputerEgress(botId: string, grants: EgressGrant[]) {
  return serialized(async () => {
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
    const chain = computerChainFor(computerBridgeNameFor(botId));
    const chains = await computerChains();
    if (!chains.includes(chain)) return;
    await writeBase(chains.filter((name) => name !== chain));
    await gateCommand(["iptables", "-w", "5", "-F", chain]);
    await gateCommand(["iptables", "-w", "5", "-X", chain]);
  });
}

/**
 * Re-resolves the names in live grants so a destination whose addresses move stays reachable,
 * and rewrites chains whose grants have all expired so the kernel drops their dead rules.
 */
export function watchGovernedNames() {
  const timer = setInterval(() => {
    for (const [botId, policy] of policies) {
      const live = policy.grants.filter((grant) => Date.parse(grant.expiresAt) > Date.now());
      const names = policyNames(live);
      void (async () => {
        const resolved = await resolveNames(names, policy.resolved);
        const changed =
          live.length !== policy.grants.length ||
          names.some(
            (name) =>
              (resolved.get(name) ?? []).join() !== (policy.resolved.get(name) ?? []).join(),
          );
        if (changed) await setComputerEgress(botId, live);
      })().catch((error) =>
        getLogger().error("governed egress refresh failed", { "bot.id": botId, error }),
      );
    }
  }, NAME_REFRESH_MS);
  timer.unref();
}
