import { randomBytes } from "node:crypto";
import type { Agent } from "node:http";
import { get as getHttp } from "node:http";
import { get as getHttps } from "node:https";
import type { Socket } from "node:net";
import { connect } from "node:net";
import { withAbort } from "@rakazo/core";
import {
  DESKTOP_STACK_CHALLENGE_HEADER,
  DESKTOP_STACK_PROOF_HEADER,
  loopbackIpAddress,
  provesStackIdentity,
} from "@rakazo/core/node/desktop-stack-identity";
import { bestEffort } from "@rakazo/logging";
import type { Session } from "electron";
import {
  desktopStackImageTag,
  isLoopbackAliasOfManagedStack,
  managedLocalOpenUrl,
  normalizeServerUrl,
  PROBE_RESPONSE_LIMIT_BYTES,
} from "../setup/setup-config.js";
import { readStackToken, readStackWebUrl } from "./local-stack.js";

const PROBE_PATH = "/.well-known/rakazo-desktop-stack";

type AliasSession = Pick<Session, "resolveHost" | "resolveProxy">;

/** Verifies the managed address or its alias without sending the token. */
export function stackAddressVerifier(stackDir: string, sessionFor: (url: string) => AliasSession) {
  async function verify(url: string, origin: string): Promise<boolean> {
    const targetOrigin = normalizeServerUrl(url);
    if (targetOrigin === null) return false;
    const exact = managedLocalOpenUrl(targetOrigin, origin);
    if (exact === null && !isLoopbackAliasOfManagedStack(targetOrigin, origin)) return false;
    const target = new URL(targetOrigin);
    const pinned = loopbackIpAddress(new URL(origin).hostname);
    if (pinned === null) return false;
    // A default fallback origin alone is no reason to probe an existing server.
    if (exact !== null && (await readStackWebUrl(stackDir, "")) !== exact) return false;
    const token = await readStackToken(stackDir);
    if (token === null) return false;
    const signal = AbortSignal.timeout(2_000);
    try {
      const session = sessionFor(target.origin);
      if ((await withAbort(session.resolveProxy(target.origin), signal)) !== "DIRECT") return false;
      const literal = loopbackIpAddress(target.hostname);
      const addresses =
        literal === null
          ? (await withAbort(session.resolveHost(target.hostname), signal)).endpoints.map(
              (endpoint) => loopbackIpAddress(endpoint.address),
            )
          : [literal];
      if (addresses.includes(null) || !addresses.includes(pinned)) return false;
      const port = Number(target.port || (target.protocol === "https:" ? 443 : 80));
      // Chromium can choose any resolved endpoint. A second listener could relay a challenge.
      const alternatives = new Set(addresses);
      alternatives.delete(pinned);
      const competing = await Promise.all(
        [...alternatives].map((address) => address === null || hasListener(address, port, signal)),
      );
      return !competing.some(Boolean) && (await ask(target, pinned, port, token, signal)) !== null;
    } catch (error) {
      if (signal.aborted) return false;
      throw error;
    }
  }

  return async (url: string, origin: string) =>
    (await bestEffort("verify the local stack address", verify(url, origin))) ?? false;
}

function hasListener(address: string, port: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: address, port, signal });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (signal.aborted) reject(signal.reason);
      else resolve(!["ECONNREFUSED", "EAFNOSUPPORT", "EADDRNOTAVAIL"].includes(error.code ?? ""));
    });
  });
}

/** Only the numeric loopback listener chosen by NativeStackController may receive local auth. */
export function proveNativeStack(
  origin: string,
  token: string,
  signal: AbortSignal,
  agent?: Agent,
) {
  const target = new URL(origin);
  const port = Number(target.port);
  if (origin !== `http://127.0.0.1:${port}` || port < 1024) return Promise.resolve(null);
  return ask(target, "127.0.0.1", port, token, signal, agent);
}

function ask(
  target: URL,
  host: string,
  port: number,
  token: string,
  signal: AbortSignal,
  agent?: Agent,
): Promise<{ imageTag: string; socket: Socket } | null> {
  const challenge = randomBytes(32).toString("hex");
  const get = target.protocol === "https:" ? getHttps : getHttp;
  return new Promise((resolve) => {
    const request = get(
      {
        host,
        port,
        path: PROBE_PATH,
        // HTTPS derives the TLS servername from Host while the connection uses the pinned IP.
        headers: { host: target.host, [DESKTOP_STACK_CHALLENGE_HEADER]: challenge },
        agent: agent ?? false,
        signal,
      },
      async (response) => {
        try {
          const socket = response.socket;
          if (response.statusCode !== 200 || (agent && !request.shouldKeepAlive))
            return resolve(null);
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of response) {
            size += chunk.length;
            if (size > PROBE_RESPONSE_LIMIT_BYTES) return resolve(null);
            chunks.push(chunk);
          }
          const imageTag = desktopStackImageTag(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          resolve(
            imageTag !== null &&
              provesStackIdentity(response.headers[DESKTOP_STACK_PROOF_HEADER], token, {
                challenge,
                imageTag,
                host: target.host,
              })
              ? { imageTag, socket }
              : null,
          );
        } catch {
          resolve(null);
        } finally {
          if (!response.complete) response.destroy();
        }
      },
    );
    // An unreachable listener or failed TLS handshake cannot prove the stack's identity.
    request.on("error", () => resolve(null));
  });
}
