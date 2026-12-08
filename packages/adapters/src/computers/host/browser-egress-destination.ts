import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { connect } from "node:net";
import { BrowserEgressHost } from "@rakazo/contracts";
import { deadlineSignal, withAbort } from "@rakazo/core";
import { allowsPublicAddresses } from "../../network/public-addresses.js";

const DNS_DEADLINE_MS = 3_000;
const CONNECT_DEADLINE_MS = 5_000;

type Address = { address: string; family: number };

/** Resolves once and dials the checked address. TLS stays between Chromium and the site. */
export async function connectBrowserEgressDestination(
  requested: string,
  approvedHosts: ReadonlySet<string>,
  signal: AbortSignal,
  resolve: (hostname: string) => Promise<Address[]> = (hostname) => lookup(hostname, { all: true }),
) {
  signal.throwIfAborted();
  const hostname = BrowserEgressHost.safeParse(requested).data;
  if (!hostname || !approvedHosts.has(hostname)) throw new Error("Site is not approved");

  const addresses = await withAbort(resolve(hostname), deadlineSignal(DNS_DEADLINE_MS, signal));
  if (!allowsPublicAddresses(addresses)) throw new Error("Site address is not public");

  const address = addresses.find(({ family }) => family === 4) ?? addresses[0]!;
  const deadline = deadlineSignal(CONNECT_DEADLINE_MS, signal);
  deadline.throwIfAborted();
  const socket = connect({ host: address.address, port: 443, family: address.family });
  try {
    await once(socket, "connect", { signal: deadline });
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
