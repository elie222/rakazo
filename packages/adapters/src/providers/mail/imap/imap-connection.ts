import { lookup } from "node:dns/promises";
import { checkServerIdentity } from "node:tls";
import { isBlockedHostname, isNonPublicAddress } from "@rakazo/contracts";
import { ClientError, withAbort } from "@rakazo/core";
import type { ImapFlow } from "imapflow";

type Resolve = (host: string) => Promise<Array<{ address: string; family: number }>>;
const resolve: Resolve = (host) => lookup(host, { all: true, verbatim: true });
const DEADLINE_MS = 25_000;

export async function publicMailAddress(
  host: string,
  resolver: Resolve = resolve,
  signal = AbortSignal.timeout(DEADLINE_MS),
) {
  if (isBlockedHostname(host)) throw new ClientError("BAD_REQUEST", "Use a public mail server.");
  const addresses = await withAbort(resolver(host), signal);
  if (!addresses.length || addresses.some(({ address }) => isNonPublicAddress(address)))
    throw new ClientError("BAD_REQUEST", "Use a public mail server.");
  return addresses[0]!.address;
}

export type MailLogin = { host: string; username: string; password: string };

export async function withImap<T>(login: MailLogin, work: (client: ImapFlow) => Promise<T>) {
  const signal = AbortSignal.timeout(DEADLINE_MS);
  let client: ImapFlow | undefined;
  const close = () => client?.close();
  try {
    // Pass the checked address, not the hostname, to the network client. Preserve the original
    // hostname for certificate validation and SNI; a second DNS lookup cannot rebind the socket.
    const address = await publicMailAddress(login.host, resolve, signal);
    const { ImapFlow: ImapClient } = await import("imapflow");
    signal.throwIfAborted();
    client = new ImapClient({
      host: address,
      servername: login.host,
      port: 993,
      secure: true,
      tls: {
        rejectUnauthorized: true,
        checkServerIdentity: (_host, cert) => checkServerIdentity(login.host, cert),
      },
      auth: { user: login.username, pass: login.password },
      logger: false,
      logRaw: false,
      disableAutoIdle: true,
      disableCompression: true,
      maxLiteralSize: 6 * 1024 * 1024,
      maxResponseSize: 8 * 1024 * 1024,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 10_000,
    });
    // The library emits unattended errors on a closed socket. Never log provider error text.
    client.on("error", () => {});
    signal.addEventListener("abort", close, { once: true });
    await withAbort(client.connect(), signal);
    return await withAbort(work(client), signal);
  } catch (error) {
    if (error instanceof ClientError) throw error;
    throw new ClientError(
      "BAD_REQUEST",
      "Could not connect to the mail server or complete the request. Check your mail settings.",
    );
  } finally {
    signal.removeEventListener("abort", close);
    close();
  }
}
