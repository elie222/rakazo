import { lookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { get as getHttp } from "node:http";
import { get as getHttps } from "node:https";
import { connect } from "node:net";
import { withAbort } from "@rakazo/core";
import {
  DESKTOP_STACK_CHALLENGE_HEADER,
  DESKTOP_STACK_PROOF_HEADER,
  loopbackIpAddress,
} from "@rakazo/core/node/desktop-stack-identity";
import type { Session } from "electron";
import {
  desktopStackImageTag,
  normalizeServerUrl,
  PROBE_RESPONSE_LIMIT_BYTES,
} from "../setup/setup-config.js";
import type { StackIdentity, StackIdentityAnswer, StackIdentityRequest } from "./stack-identity.js";

/** Where the web server says which stack it is; `main.ts` asks the same path under the token. */
const DESKTOP_STACK_PROBE_PATH = "/.well-known/rakazo-desktop-stack";

const NOTHING_PROVED: StackIdentityAnswer = { proof: null, imageTag: null };

/** Resolves a host name to every address it names. */
export type ResolveHost = (hostname: string) => Promise<string[]>;

/** Both loopback addresses, as Chromium lists them for `localhost`. */
const LOOPBACK = ["::1", "127.0.0.1"];

/**
 * Resolves a host name without the app window's resolver. `localhost` and every name under it
 * name both loopback addresses, whatever the hosts file says: RFC 6761 reserves them, and
 * Chromium, which loads the app's pages, asks no one about them. Another name is left to this
 * computer's own resolver.
 */
const resolveHost: ResolveHost = async (hostname) =>
  /^(?:[^.]+\.)*localhost\.?$/i.test(hostname)
    ? LOOPBACK
    : (await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

/**
 * The identity request as the app sends it. The host of the address asked about is resolved by
 * the session that loads that address, as the app window resolves it, so the question reaches
 * every listener that window can.
 *
 * `sessionFor` only gives that session. Selecting one for an address can load the address in a
 * hidden window, and the address asked about here is not vouched for until the stack's own
 * address has answered for it, so nothing may be loaded there.
 */
export function stackIdentityRequestThrough(
  sessionFor: (url: string) => Pick<Session, "resolveHost">,
): StackIdentity["proveIdentity"] {
  return async (request, signal) => {
    // Looked up when a name is to be resolved, so an address written as a literal needs no session.
    const resolve: ResolveHost = async (hostname) => {
      const { endpoints } = await withAbort(sessionFor(request.url).resolveHost(hostname), signal);
      return endpoints.map((endpoint) => endpoint.address);
    };
    try {
      return await requestStackIdentity(request, signal, resolve);
    } catch {
      // Cut short, or a session that did not answer in time: nothing is proven.
      return [];
    }
  };
}

/**
 * Asks who answers at `url`, a loopback spelling of the stack's own origin. Only the fresh
 * challenge travels there, never the stack token, so any loopback address may be asked.
 *
 * The question reaches the stack's own bind address alone, by its address, as the host of `url`.
 * Another server can hold another address of the same name, relay the question to the stack and
 * hand back its proof, and the app window would reach that server as readily as the stack. So
 * nothing is asked of such an address, one that accepts connections refuses the whole name, and
 * a name that does not have the stack's address is not the stack's.
 *
 * Resolves to what the stack's address answered, and to nothing when it could not be asked. A
 * listener that answers without proving itself is listed with no proof, so it cannot pass
 * unnoticed.
 */
export async function requestStackIdentity(
  { url, bindAddress, challenge }: StackIdentityRequest,
  signal: AbortSignal,
  resolve: ResolveHost = resolveHost,
): Promise<StackIdentityAnswer[]> {
  const target = serverUrl(url);
  if (target === null) return [];
  try {
    const named = await loopbackAddresses(target.hostname, resolve, signal);
    if (named === null || !named.includes(bindAddress)) return [];
    const busy = await Promise.all(
      named
        .filter((address) => address !== bindAddress)
        .map((address) => acceptsConnections(address, portOf(target), signal)),
    );
    if (busy.some(Boolean)) return [];
    const answer = await ask(bindAddress, target, challenge, signal);
    return answer === null ? [] : [answer];
  } catch {
    // Cut short, or a name that did not resolve in time: nothing is proven.
    return [];
  }
}

/** The server `input` names, or null when it is no server address the app accepts. */
function serverUrl(input: string): URL | null {
  const origin = normalizeServerUrl(input);
  return origin === null ? null : new URL(origin);
}

/** The port a URL is served on, the scheme's default port included. */
function portOf(url: URL): number {
  return url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
}

/**
 * The loopback addresses `hostname` names, or null when it names any other address, or none.
 * A literal is taken as it is written; any other name is resolved by `resolve`.
 */
async function loopbackAddresses(
  hostname: string,
  resolve: ResolveHost,
  signal: AbortSignal,
): Promise<string[] | null> {
  const literal = loopbackIpAddress(hostname);
  const found = literal === null ? await withAbort(resolve(hostname), signal) : [literal];
  const addresses: string[] = [];
  for (const candidate of found) {
    const address = loopbackIpAddress(candidate);
    if (address === null) return null;
    if (!addresses.includes(address)) addresses.push(address);
  }
  return addresses.length > 0 ? addresses : null;
}

/** True when something accepts a connection on loopback `address` and `port`. */
function acceptsConnections(address: string, port: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: address, port, signal });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    // Nothing listens there: the connection was refused, or this computer has no such address,
    // as `::1` without IPv6. One cut short has decided nothing.
    socket.on("error", () => (signal.aborted ? reject(signal.reason) : resolve(false)));
  });
}

/**
 * Asks the listener on loopback `address` as the host of `target`, and reads its answer. Null
 * when nothing accepts connections there.
 */
function ask(
  address: string,
  target: URL,
  challenge: string,
  signal: AbortSignal,
): Promise<StackIdentityAnswer | null> {
  return new Promise((resolve) => {
    const get = target.protocol === "https:" ? getHttps : getHttp;
    const request = get(
      {
        host: address,
        port: portOf(target),
        path: DESKTOP_STACK_PROBE_PATH,
        // Asked as the address the person chose, as a client reaching it by that name would.
        headers: { host: target.host, [DESKTOP_STACK_CHALLENGE_HEADER]: challenge },
        agent: false,
        signal,
      },
      async (response) => {
        const proof = response.headers[DESKTOP_STACK_PROOF_HEADER];
        const ok =
          response.statusCode !== undefined &&
          response.statusCode >= 200 &&
          response.statusCode < 300;
        resolve({
          proof: typeof proof === "string" ? proof : null,
          imageTag: ok ? desktopStackImageTag(await readJson(response)) : null,
        });
      },
    );
    // A listener took the connection and failed to answer, or the question was cut short.
    request.on("error", (error: NodeJS.ErrnoException) =>
      resolve(error.code === "ECONNREFUSED" ? null : NOTHING_PROVED),
    );
  });
}

/** The JSON of a small response body, or null when there is none, it is too large, or it is cut short. */
function readJson(response: IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = (body: unknown) => {
      response.destroy();
      resolve(body);
    };
    response.on("data", (chunk: Buffer) => {
      // Larger than the stack's answer, so it is not read to its end.
      if (size + chunk.length > PROBE_RESPONSE_LIMIT_BYTES) done(null);
      else {
        size += chunk.length;
        chunks.push(chunk);
      }
    });
    response.once("end", () => {
      try {
        done(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        done(null);
      }
    });
    response.on("error", () => done(null));
    // Before `end`, this is a connection that dropped.
    response.once("close", () => done(null));
  });
}
