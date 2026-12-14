import { z } from "zod";
import { ipVersion } from "../clients/network-host.js";

/**
 * Governed computer egress: what a control plane may open for a computer on a sandbox host. A
 * destination is an IPv4 address, an IPv4 CIDR or a DNS name the host resolves when it applies
 * the grant; enforcement is by address, so a name opens every address it resolves to.
 */

/** A dotted-quad IPv4 address, nothing looser. */
export function isEgressIpv4(value: string) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(value) && ipVersion(value) === 4;
}

const hostnamePattern =
  /^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))*\.?$/i;

export function parseEgressHost(
  value: string,
): { kind: "address"; cidr: string } | { kind: "name"; name: string } | undefined {
  const host = value.trim();
  const [address, prefix, ...rest] = host.split("/");
  if (address && isEgressIpv4(address) && rest.length === 0) {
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

export const EgressDestinationSchema = z.object({
  host: z.string().refine((value) => parseEgressHost(value) !== undefined, {
    message: "host must be an IPv4 address, an IPv4 CIDR or a DNS name",
  }),
  ports: z.array(z.number().int().min(1).max(65535)).min(1).max(15).optional(),
});

const EgressGrantSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/),
  destinations: z.array(EgressDestinationSchema).min(1).max(64),
  expiresAt: z.iso.datetime(),
  /** Also let the computer ask its DNS servers. Implied when a destination is a name. */
  dns: z.boolean().optional(),
});

/** The most grants a computer holds at once. */
export const MAX_EGRESS_GRANTS = 32;

export const EgressPolicySchema = z.object({
  grants: z.array(EgressGrantSchema).max(MAX_EGRESS_GRANTS),
  /**
   * When the control plane read this policy (database clock, microseconds). A host keeps the
   * newest it has applied, so a policy read before a revoke cannot land after it and reopen it.
   */
  revision: z.number().int().nonnegative().optional(),
});

export type EgressDestination = z.infer<typeof EgressDestinationSchema>;
export type EgressGrant = z.infer<typeof EgressGrantSchema>;
