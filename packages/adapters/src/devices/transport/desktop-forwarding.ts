import { createHmac, timingSafeEqual } from "node:crypto";
import { createSocket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { networkInterfaces } from "node:os";
import { isTimeoutError } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
import type { HostComputerRequest } from "../../computers/host/host-computer-protocol.js";
import {
  HOST_COMPUTER_MAX_BYTES,
  hostComputerRequest,
} from "../../computers/host/host-computer-protocol.js";
import type { UserDeviceRevokeReason } from "../../computers/host/user-device-protocol.js";
import { userDeviceRevokeReason } from "../../computers/host/user-device-protocol.js";

/** Internal API endpoints other processes forward to. Not under /api, so the public proxy never routes them. */
export const USER_DEVICE_FORWARD_PATH = "/internal/user-devices/request";
export const USER_DEVICE_DISCONNECT_PATH = "/internal/user-devices/disconnect";
export const USER_DEVICE_OFFLINE_MESSAGE =
  "Your computer is not connected. Open the Rakazo desktop app.";
export const DISCONNECTED_MESSAGE = "Your computer disconnected. Check the result before retrying.";
export const MAX_MESSAGE_BYTES = HOST_COMPUTER_MAX_BYTES + 64 * 1024;
const FORWARD_FAILED_MESSAGE =
  "Rakazo could not reach your computer. Check the result before retrying.";

export class UserDeviceOfflineError extends Error {
  constructor(message = USER_DEVICE_OFFLINE_MESSAGE, options?: ErrorOptions) {
    super(message, options);
    this.name = "UserDeviceOfflineError";
  }
}

/** API and worker share ENCRYPTION_KEY; forwarding uses a key derived from it for this purpose only. */
export function userDeviceForwardSecret(encryptionKey: string): string {
  return createHmac("sha256", encryptionKey).update("rakazo:user-device-forward:v1").digest("hex");
}

export function validUserDeviceForwardSecret(expected: string, header: string | null | undefined) {
  const supplied = /^Bearer (.+)$/.exec(header ?? "")?.[1];
  if (!supplied) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(supplied);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The local address this host sends from to reach `host`. A UDP connect only picks the route; nothing is sent. */
export async function routeSourceAddress(host: string): Promise<string | undefined> {
  try {
    const target = await lookup(host);
    const socket = createSocket(target.family === 6 ? "udp6" : "udp4");
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("error", reject);
        socket.connect(9, target.address, resolve);
      });
      return socket.address().address;
    } finally {
      socket.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * The base URL other processes reach this API process at: the configured forward origin, else
 * its bind address. A wildcard bind advertises the address it reaches the database from, since
 * every forwarding process reaches the database too; a container on several networks lists them
 * in no fixed order.
 */
export async function userDeviceInternalAddress(
  {
    apiHost: host,
    port,
    databaseUrl,
    userDeviceForwardOrigin,
  }: { apiHost: string; port: number; databaseUrl: string; userDeviceForwardOrigin?: string },
  system = { interfaces: networkInterfaces, sourceAddress: routeSourceAddress },
): Promise<string> {
  if (userDeviceForwardOrigin) return userDeviceForwardOrigin;
  let address = host;
  if (!host || host === "0.0.0.0" || host === "::") {
    const candidates = Object.values(system.interfaces())
      .flat()
      .filter((entry) => entry && !entry.internal);
    const databaseHost = URL.parse(databaseUrl)?.hostname.replace(/^\[|\]$/g, "");
    const toDatabase = databaseHost ? await system.sourceAddress(databaseHost) : undefined;
    address =
      candidates.find((entry) => entry?.address === toDatabase)?.address ??
      candidates.find((entry) => entry?.family === "IPv4")?.address ??
      candidates.find((entry) => entry?.family === "IPv6" && !entry.address.startsWith("fe80"))
        ?.address ??
      "127.0.0.1";
  }
  return `http://${address.includes(":") ? `[${address}]` : address}:${port}`;
}

export interface UserDeviceRoute {
  deviceId: string;
  userId: string;
  connectionId: string;
}

/** Body of a forwarded request; the forward secret authorizes it. */
export const userDeviceDisconnectBody = z.object({
  deviceId: z.string().min(1).max(64),
  reason: userDeviceRevokeReason.optional(),
});

export const userDeviceForwardBody = z.object({
  deviceId: z.string().min(1).max(64),
  userId: z.string().min(1).max(128),
  connectionId: z.string().min(1).max(64),
  request: hostComputerRequest,
});

function forwardNetworkReason(error: unknown): string {
  if (isTimeoutError(error)) return "timeout";
  const direct = (error as { code?: unknown } | null)?.code;
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  const code = typeof direct === "string" ? direct : typeof cause === "string" ? cause : undefined;
  switch (code) {
    case "UND_ERR_CONNECT_TIMEOUT":
      return "connect_timeout";
    case "UND_ERR_HEADERS_TIMEOUT":
    case "UND_ERR_BODY_TIMEOUT":
      return "response_timeout";
    case "ECONNREFUSED":
      return "connection_refused";
    case "ECONNRESET":
    case "UND_ERR_SOCKET":
      return "connection_reset";
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return "host_unreachable";
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "dns_error";
    default:
      return "network_error";
  }
}

/** Sends a request to the API that holds an already-selected desktop connection. Never selects another device or retries a request. */
export class DesktopDeviceForwarder {
  constructor(
    private readonly secret: string,
    private readonly fetch: typeof globalThis.fetch = globalThis.fetch,
  ) {}

  async *frames(
    address: string,
    route: UserDeviceRoute,
    request: HostComputerRequest,
    signal: AbortSignal,
  ): AsyncIterable<unknown> {
    const started = performance.now();
    let response: Response;
    try {
      response = await this.post(address, USER_DEVICE_FORWARD_PATH, { ...route, request }, signal);
    } catch (error) {
      signal.throwIfAborted();
      getLogger().warn("user device request forward failed", {
        "device.id": route.deviceId,
        "connection.id": route.connectionId,
        method: request.method,
        reason: forwardNetworkReason(error),
        durationMs: Math.round(performance.now() - started),
        error,
      });
      throw new Error(FORWARD_FAILED_MESSAGE, { cause: error });
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      if (response.status === 409) throw new UserDeviceOfflineError();
      getLogger().warn("user device request forward failed", {
        "device.id": route.deviceId,
        "connection.id": route.connectionId,
        method: request.method,
        reason: !response.ok ? "http_error" : "empty_body",
        status: response.status,
        durationMs: Math.round(performance.now() - started),
      });
      throw new Error(FORWARD_FAILED_MESSAGE);
    }
    yield* ndjson(response.body, signal);
  }

  async disconnect(
    address: string,
    deviceId: string,
    reason?: UserDeviceRevokeReason,
  ): Promise<void> {
    const started = performance.now();
    await this.post(
      address,
      USER_DEVICE_DISCONNECT_PATH,
      { deviceId, reason },
      AbortSignal.timeout(5_000),
    )
      .then(async (response) => {
        if (!response.ok)
          getLogger().warn("user device disconnect forward failed", {
            "device.id": deviceId,
            reason: "http_error",
            status: response.status,
            ...(reason ? { revokeReason: reason } : {}),
            durationMs: Math.round(performance.now() - started),
          });
        await response.body?.cancel();
      })
      .catch((error) =>
        getLogger().warn("user device disconnect forward failed", {
          "device.id": deviceId,
          reason: forwardNetworkReason(error),
          ...(reason ? { revokeReason: reason } : {}),
          durationMs: Math.round(performance.now() - started),
          error,
        }),
      );
  }

  private post(
    address: string,
    path: typeof USER_DEVICE_FORWARD_PATH | typeof USER_DEVICE_DISCONNECT_PATH,
    body: unknown,
    signal: AbortSignal,
  ): Promise<Response> {
    return this.fetch(new URL(path, address), {
      method: "POST",
      headers: { authorization: `Bearer ${this.secret}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal,
    });
  }
}

/** The receiving API streams raw desktop frames. If the HTTP reader leaves, stop its socket request. */
export function forwardedDesktopStream(
  signal: AbortSignal,
  frames: (signal: AbortSignal) => AsyncIterable<unknown>,
): Response {
  const controller = new AbortController();
  const linked = AbortSignal.any([signal, controller.signal]);
  const iterator = frames(linked)[Symbol.asyncIterator]();
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async pull(stream) {
      try {
        const next = await iterator.next();
        if (next.done) stream.close();
        else stream.enqueue(encoder.encode(`${JSON.stringify(next.value)}\n`));
      } catch (error) {
        const message = error instanceof Error ? error.message : DISCONNECTED_MESSAGE;
        stream.enqueue(encoder.encode(`${JSON.stringify({ error: message })}\n`));
        stream.close();
      }
    },
    async cancel(reason) {
      controller.abort(reason);
      await iterator.return?.();
    },
  });
  return new Response(body, {
    headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" },
  });
}

async function* ndjson(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = body.getReader();
  const abort = () => void reader.cancel(signal.reason).catch(() => undefined);
  signal.addEventListener("abort", abort, { once: true });
  const decoder = new TextDecoder();
  let pending = "";
  try {
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) return;
      pending += decoder.decode(chunk.value, { stream: true });
      let newline = pending.indexOf("\n");
      while (newline !== -1) {
        if (newline > MAX_MESSAGE_BYTES)
          throw new Error("Response from your computer is too large");
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        yield JSON.parse(line) as unknown;
        newline = pending.indexOf("\n");
      }
      if (pending.length > MAX_MESSAGE_BYTES)
        throw new Error("Response from your computer is too large");
    }
  } finally {
    signal.removeEventListener("abort", abort);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
