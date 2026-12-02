import { isIPv4 } from "node:net";

// Docker hands each network a /16 or /20 from about 31 default pools shared by the whole host.
// When those run out, computer networks take a /26 each (62 addresses: the computer and its
// screen peers) from this range instead, which fits 1,024 of them.
const DEFAULT_COMPUTER_SUBNETS = "10.213.0.0/16";
const COMPUTER_SUBNET_PREFIX = 26;

type Ipv4Range = { start: number; end: number };

function parseIpv4(address: string) {
  return address.split(".").reduce((value, octet) => value * 256 + Number(octet), 0);
}

function formatIpv4(value: number) {
  return [24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256).join(".");
}

function parseIpv4Cidr(cidr: string): Ipv4Range | undefined {
  const [address, prefixText] = cidr.split("/");
  const prefix = Number(prefixText);
  if (!address || !isIPv4(address) || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return undefined;
  }
  const size = 2 ** (32 - prefix);
  const start = Math.floor(parseIpv4(address) / size) * size;
  return { start, end: start + size - 1 };
}

export function resolveComputerSubnets(value = process.env.SANDBOX_COMPUTER_SUBNETS): Ipv4Range {
  const cidr = value?.trim() || DEFAULT_COMPUTER_SUBNETS;
  const range = parseIpv4Cidr(cidr);
  if (!range || range.end - range.start + 1 < 2 ** (32 - COMPUTER_SUBNET_PREFIX)) {
    throw new Error(
      `Unsupported SANDBOX_COMPUTER_SUBNETS: ${cidr}. Use an IPv4 range of /${COMPUTER_SUBNET_PREFIX} or larger`,
    );
  }
  return range;
}

/** The first /26 in the range that no existing network's subnet overlaps. */
export function freeComputerSubnet(range: Ipv4Range, usedSubnets: string[]) {
  const used = usedSubnets.flatMap((cidr) => parseIpv4Cidr(cidr) ?? []);
  const size = 2 ** (32 - COMPUTER_SUBNET_PREFIX);
  for (let start = range.start; start + size - 1 <= range.end; start += size) {
    const end = start + size - 1;
    if (!used.some((taken) => taken.start <= end && start <= taken.end)) {
      return `${formatIpv4(start)}/${COMPUTER_SUBNET_PREFIX}`;
    }
  }
  return undefined;
}
