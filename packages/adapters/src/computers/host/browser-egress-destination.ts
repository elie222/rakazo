import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { connect } from "node:net";
import { BrowserEgressHost } from "@rakazo/contracts";
import { isDocumentationAddress } from "@rakazo/contracts/network-host";
import { ClientError, deadlineSignal, withAbort } from "@rakazo/core";
import { allowsPublicAddresses } from "../../network/public-addresses.js";

const DNS_DEADLINE_MS = 3_000;
const CONNECT_DEADLINE_MS = 5_000;

type Address = { address: string; family: number };

export class BrowserEgressRefusedError extends ClientError {
  constructor(message: string) {
    super("FORBIDDEN", message);
  }
}

/** Resolves once and dials only checked addresses. TLS stays between Chromium and the site. */
export async function connectBrowserEgressDestination(
  requested: string,
  approvedHosts: ReadonlySet<string>,
  signal: AbortSignal,
  resolve: (hostname: string) => Promise<Address[]> = (hostname) => lookup(hostname, { all: true }),
) {
  signal.throwIfAborted();
  const hostname = BrowserEgressHost.safeParse(requested).data;
  if (!hostname || (approvedHosts.size > 0 && !approvedHosts.has(hostname)))
    throw new BrowserEgressRefusedError("Site is not approved");

  const addresses = await withAbort(resolve(hostname), deadlineSignal(DNS_DEADLINE_MS, signal));
  if (
    addresses.some(({ address }) => isDocumentationAddress(address)) ||
    !allowsPublicAddresses(addresses)
  )
    throw new BrowserEgressRefusedError("Site address is not public");

  const deadline = deadlineSignal(CONNECT_DEADLINE_MS, signal);
  deadline.throwIfAborted();
  const first = addresses[0]!;
  const socket = connect({
    host: hostname,
    port: 443,
    autoSelectFamily: true,
    // Node can try each address, and the lookup cannot resolve the hostname a second time.
    lookup: (_host, options, callback) => {
      if (options.all) callback(null, addresses);
      else callback(null, first.address, first.family);
    },
  });
  try {
    await once(socket, "connect", { signal: deadline });
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
