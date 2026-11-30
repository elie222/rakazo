import { setImmediate } from "node:timers/promises";
import { getCACertificates } from "node:tls";
import { bestEffort } from "@rakazo/logging";
import type { Dispatcher } from "undici";
import type { ResolveHostname } from "../../../network/network-address.js";

const MAX_TRANSPORTS = 32;

export const GATEWAY_KEEP_ALIVE = {
  keepAliveTimeout: 30_000,
  keepAliveMaxTimeout: 60_000,
};

type Transport = { dispatcher: Dispatcher; starting: number; retired: boolean };

const transports = new Map<string, Transport>();
const resolverIds = new WeakMap<ResolveHostname, number>();
let nextResolverId = 0;
let trustedCertificates: readonly string[] | undefined;
let verifiesCertificates: boolean | undefined;

function resolverId(resolve: ResolveHostname): number {
  let id = resolverIds.get(resolve);
  if (id === undefined) {
    id = nextResolverId++;
    resolverIds.set(resolve, id);
  }
  return id;
}

function close(transport: Transport): void {
  // Undici closes idle sockets and lets dispatched responses finish.
  void bestEffort("close compatible gateway transport", transport.dispatcher.close());
}

function retire(key: string, transport: Transport): void {
  if (transport.retired) return;
  transport.retired = true;
  transports.delete(key);
  if (transport.starting === 0) close(transport);
}

export function compatibleTransportTls(): {
  rejectUnauthorized: boolean;
  certificates: readonly string[] | undefined;
} {
  const rejectUnauthorized = process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0";
  const certificates = rejectUnauthorized ? getCACertificates("default") : undefined;
  if (certificates !== trustedCertificates || rejectUnauthorized !== verifiesCertificates) {
    trustedCertificates = certificates;
    verifiesCertificates = rejectUnauthorized;
    for (const [key, transport] of transports) retire(key, transport);
  }
  return { rejectUnauthorized, certificates };
}

export async function withCompatibleTransport(
  resolve: ResolveHostname,
  policy: readonly unknown[],
  create: () => Dispatcher,
  send: (dispatcher: Dispatcher) => Promise<Response>,
  signal?: AbortSignal | null,
): Promise<Response> {
  const key = JSON.stringify([resolverId(resolve), ...policy]);
  let transport = transports.get(key);
  const reused = transport !== undefined;
  if (transport) {
    transports.delete(key);
  } else {
    transport = { dispatcher: create(), starting: 0, retired: false };
  }
  transports.set(key, transport);
  const oldest = transports.entries().next().value;
  if (transports.size > MAX_TRANSPORTS && oldest) retire(...oldest);

  // Fetch may yield before dispatch. Hold off closing until it has a response or fails.
  transport.starting++;
  try {
    // Undici marks a completed HTTP/1.1 socket reusable on its next event-loop turn.
    if (reused) await setImmediate();
    return await send(transport.dispatcher);
  } catch (error) {
    if (!signal?.aborted) retire(key, transport);
    throw error;
  } finally {
    transport.starting--;
    if (transport.retired && transport.starting === 0) close(transport);
  }
}
