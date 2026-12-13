import { isIPv4 } from "node:net";
import { z } from "zod";

/**
 * Governed egress (SANDBOX_COMPUTER_EGRESS=governed): a computer has no outbound network until
 * its control plane grants destinations, each grant for a bounded time. Rules live in the host's
 * filter table, keyed on the computer's named bridge (rakazo-c<hash>), and are applied through
 * the egress gate container (governed-egress.ts). This file only builds the rule text.
 *
 * Layout:
 *   DOCKER-USER  -j RAKAZO-GOVERNED                 (first rule)
 *   RAKAZO-GOVERNED
 *     -i rakazo-c+ ctstate ESTABLISHED ctdir REPLY  replies on connections opened *to* a computer
 *     -i rakazo-c<h> -j RKZ-<h>                     one per computer
 *     -i rakazo-c+ -j DROP                          anything else, including a computer whose
 *                                                   chain is missing, goes nowhere
 *   RKZ-<h>
 *     -d <address> [-p <proto> --dports …] -m time --datestop <grant expiry> -j ACCEPT
 *     -j DROP
 *   INPUT -j RAKAZO-GOVERNED-IN: computers never open connections to the host itself.
 *
 * The supervisor runs on the host network and reaches computers from the host, so no bridge
 * peer is exempt: a computer's only path out is its own chain.
 *
 * Connections a computer opened are not let through as ESTABLISHED, so a revoke or an expiry
 * cuts them too. The time match makes the kernel itself enforce each grant's expiry, even if
 * the supervisor and control plane are both gone.
 */

export const GOVERNED_CHAIN = "RAKAZO-GOVERNED";
export const GOVERNED_INPUT_CHAIN = "RAKAZO-GOVERNED-IN";
export const COMPUTER_CHAIN_PREFIX = "RKZ-";
const BRIDGE_PREFIX = "rakazo-c";
/** Public resolvers governed computers ask when SANDBOX_COMPUTER_DNS names none. */
export const GOVERNED_DEFAULT_DNS = ["1.1.1.1", "1.0.0.1"];

const MAX_GRANTS = 32;
const MAX_DESTINATIONS = 64;
const MAX_ADDRESSES_PER_NAME = 16;

const hostnamePattern =
  /^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))*\.?$/i;

/** An IPv4 address or CIDR, or a DNS name resolved when the grant is applied. */
export function parseDestinationHost(value: string):
  | { kind: "address"; cidr: string }
  | { kind: "name"; name: string }
  | undefined {
  const host = value.trim();
  const [address, prefix, ...rest] = host.split("/");
  if (address && isIPv4(address) && rest.length === 0) {
    if (prefix === undefined) return { kind: "address", cidr: `${address}/32` };
    const bits = Number(prefix);
    if (/^\d{1,2}$/.test(prefix) && bits >= 0 && bits <= 32)
      return { kind: "address", cidr: `${address}/${bits}` };
    return undefined;
  }
  if (!host.includes("/") && !host.includes(":") && hostnamePattern.test(host))
    return { kind: "name", name: host.toLowerCase().replace(/\.$/, "") };
  return undefined;
}

export const egressDestinationSchema = z.object({
  host: z.string().refine((value) => parseDestinationHost(value) !== undefined, {
    message: "host must be an IPv4 address, an IPv4 CIDR or a DNS name",
  }),
  ports: z.array(z.number().int().min(1).max(65535)).max(15).optional(),
  protocol: z.enum(["tcp", "udp", "any"]).optional(),
});

export const egressGrantSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/),
  destinations: z.array(egressDestinationSchema).min(1).max(MAX_DESTINATIONS),
  expiresAt: z.iso.datetime(),
  /** Also let the computer ask its DNS servers. Implied when a destination is a name. */
  dns: z.boolean().optional(),
});

export const egressPolicySchema = z.object({
  grants: z.array(egressGrantSchema).max(MAX_GRANTS),
});

export type EgressDestination = z.infer<typeof egressDestinationSchema>;
export type EgressGrant = z.infer<typeof egressGrantSchema>;

/** Addresses a name resolved to when its grant was applied. */
export type ResolvedNames = ReadonlyMap<string, readonly string[]>;

export function computerChainFor(bridge: string) {
  if (!bridge.startsWith(BRIDGE_PREFIX)) throw new Error(`not a computer bridge: ${bridge}`);
  return `${COMPUTER_CHAIN_PREFIX}${bridge.slice(BRIDGE_PREFIX.length)}`;
}

export function bridgeForComputerChain(chain: string) {
  return `${BRIDGE_PREFIX}${chain.slice(COMPUTER_CHAIN_PREFIX.length)}`;
}

/** The names a policy needs resolved before its rules can be built. */
export function policyNames(grants: readonly EgressGrant[]) {
  const names = new Set<string>();
  for (const grant of grants)
    for (const destination of grant.destinations) {
      const parsed = parseDestinationHost(destination.host);
      if (parsed?.kind === "name") names.add(parsed.name);
    }
  return [...names].sort();
}

/** iptables' time match takes UTC without a zone suffix and second precision. */
export function iptablesDatestop(expiresAt: Date) {
  return expiresAt.toISOString().slice(0, 19);
}

function portMatch(destination: EgressDestination): string[] {
  const protocol = destination.protocol ?? (destination.ports?.length ? "tcp" : "any");
  const protocols = protocol === "any" && destination.ports?.length ? ["tcp", "udp"] : [protocol];
  return protocols.map((proto) => {
    const parts: string[] = [];
    if (proto !== "any") parts.push(`-p ${proto}`);
    if (destination.ports?.length)
      parts.push(`-m multiport --dports ${[...new Set(destination.ports)].join(",")}`);
    return parts.join(" ");
  });
}

export interface ComputerChainRules {
  /** iptables-restore input that replaces the computer's chain in one step. */
  restore: string;
  /** Per grant, the addresses it opened. */
  grants: Array<{ id: string; expiresAt: string; addresses: string[] }>;
}

/**
 * The full rule set for one computer. Grants already expired are left out; the time match
 * retires the rest at their expiry. Names that did not resolve open nothing.
 */
export function computerChainRules(
  bridge: string,
  grants: readonly EgressGrant[],
  resolved: ResolvedNames,
  dnsServers: readonly string[],
  now = new Date(),
): ComputerChainRules {
  const chain = computerChainFor(bridge);
  const lines = ["*filter", `:${chain} - [0:0]`];
  const summary: ComputerChainRules["grants"] = [];
  for (const grant of grants) {
    const expiresAt = new Date(grant.expiresAt);
    if (!(expiresAt.getTime() > now.getTime())) continue;
    const stop = iptablesDatestop(expiresAt);
    const tail = `-m time --datestop ${stop} -m comment --comment "grant:${grant.id}" -j ACCEPT`;
    const addresses = new Set<string>();
    let usesNames = false;
    for (const destination of grant.destinations) {
      const parsed = parseDestinationHost(destination.host);
      if (!parsed) continue;
      const cidrs =
        parsed.kind === "address"
          ? [parsed.cidr]
          : (resolved.get(parsed.name) ?? [])
              .filter((address) => isIPv4(address))
              .slice(0, MAX_ADDRESSES_PER_NAME)
              .map((address) => `${address}/32`);
      if (parsed.kind === "name") usesNames = true;
      for (const cidr of cidrs) {
        addresses.add(cidr);
        for (const match of portMatch(destination))
          lines.push(`-A ${chain} -d ${cidr}${match ? ` ${match}` : ""} ${tail}`);
      }
    }
    if (grant.dns || usesNames) {
      for (const server of dnsServers.filter((address) => isIPv4(address))) {
        for (const proto of ["udp", "tcp"])
          lines.push(`-A ${chain} -d ${server}/32 -p ${proto} --dport 53 ${tail}`);
      }
    }
    summary.push({ id: grant.id, expiresAt: expiresAt.toISOString(), addresses: [...addresses] });
  }
  lines.push(`-A ${chain} -j DROP`, "COMMIT", "");
  return { restore: lines.join("\n"), grants: summary };
}

/** The base chains, with a jump for each computer chain that exists. */
export function governedBaseRules(computerChains: readonly string[]) {
  const lines = [
    "*filter",
    `:${GOVERNED_CHAIN} - [0:0]`,
    `:${GOVERNED_INPUT_CHAIN} - [0:0]`,
    `-A ${GOVERNED_CHAIN} -i ${BRIDGE_PREFIX}+ -m conntrack --ctstate ESTABLISHED,RELATED --ctdir REPLY -j RETURN`,
    ...[...computerChains]
      .sort()
      .map((chain) => `-A ${GOVERNED_CHAIN} -i ${bridgeForComputerChain(chain)} -j ${chain}`),
    `-A ${GOVERNED_CHAIN} -i ${BRIDGE_PREFIX}+ -j DROP`,
    `-A ${GOVERNED_INPUT_CHAIN} -i ${BRIDGE_PREFIX}+ -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT`,
    `-A ${GOVERNED_INPUT_CHAIN} -i ${BRIDGE_PREFIX}+ -j DROP`,
    "COMMIT",
    "",
  ];
  return lines.join("\n");
}

/** IPv6 never leaves or reaches the host from a governed computer. */
export function governedBaseRulesV6() {
  return [
    "*filter",
    `:${GOVERNED_CHAIN} - [0:0]`,
    `-A ${GOVERNED_CHAIN} -i ${BRIDGE_PREFIX}+ -m conntrack --ctstate ESTABLISHED,RELATED --ctdir REPLY -j RETURN`,
    `-A ${GOVERNED_CHAIN} -i ${BRIDGE_PREFIX}+ -j DROP`,
    "COMMIT",
    "",
  ].join("\n");
}

/** Computer chains named in `iptables -S` output. */
export function listedComputerChains(rules: string) {
  return rules
    .split("\n")
    .map((line) => /^-N (RKZ-[0-9a-z]+)$/.exec(line.trim())?.[1])
    .filter((chain): chain is string => Boolean(chain));
}
