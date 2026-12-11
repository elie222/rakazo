import { BlockList } from "node:net";
import { networkInterfaces } from "node:os";
import { isNonPublicAddress } from "@rakazo/contracts";

/** Reject non-public addresses and public addresses assigned to this machine. */
export function allowsPublicAddresses(
  addresses: readonly { address: string; family: number }[],
  interfaces = networkInterfaces(),
) {
  const local = new BlockList();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      local.addAddress(entry.address, entry.family === "IPv4" ? "ipv4" : "ipv6");
    }
  }
  return (
    addresses.length > 0 &&
    addresses.every(
      ({ address, family }) =>
        !isNonPublicAddress(address) && !local.check(address, family === 4 ? "ipv4" : "ipv6"),
    )
  );
}
