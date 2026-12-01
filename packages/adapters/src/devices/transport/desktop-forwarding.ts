import { createHmac, timingSafeEqual } from "node:crypto";
import { networkInterfaces } from "node:os";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
import type { HostComputerRequest } from "../../computers/host/host-computer-protocol.js";
import {
  desktopInvocationCapability,
  HOST_COMPUTER_MAX_BYTES,
  hostActDelivery,
  hostComputerRequest,
  hostExecuteDelivery,
  hostObserveDelivery,
} from "../../computers/host/host-computer-protocol.js";
import type { UserDeviceRevokeReason } from "../../computers/host/user-device-protocol.js";
import { userDeviceRevokeReason } from "../../computers/host/user-device-protocol.js";

/** Internal API endpoints other processes forward to. Not under /api, so the public proxy never routes them. */
export const USER_DEVICE_FORWARD_PATH = "/internal/user-devices/request";
export const USER_DEVICE_DISCONNECT_PATH = "/internal/user-devices/disconnect";
/** Private API/worker negotiation. An older socket holder cannot distinguish a lost stream from a host rejection. */
export const DESKTOP_ERROR_ORIGIN_HEADER = "x-rakazo-desktop-error-origin";
export class DesktopHostResponseError extends Error {}
/** The selected socket holder refused before writing a request to the device. */
export class DesktopDispatchRefusal extends Error {}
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

/** The base URL other processes reach this API process at; a bound wildcard host uses the first network address. */
export function userDeviceInternalAddress(host: string, port: number): string {
  let address = host;
  if (!host || host === "0.0.0.0" || host === "::") {
    const candidates = Object.values(networkInterfaces())
      .flat()
      .filter((entry) => entry && !entry.internal);
    address =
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

const forwardTarget = {
  deviceId: z.string().min(1).max(64),
  userId: z.string().min(1).max(128),
  connectionId: z.string().min(1).max(64),
};
export const userDeviceForwardBody = z.union([
  z.object({ ...forwardTarget, request: hostComputerRequest }),
  z
    .strictObject({
      ...forwardTarget,
      invocation: z.union([hostObserveDelivery, hostActDelivery, hostExecuteDelivery]),
    })
    .transform(({ invocation, ...route }) => ({ ...route, request: invocation })),
]);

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
    let response: Response;
    const capability = desktopInvocationCapability(request);
    try {
      response = await this.post(
        address,
        USER_DEVICE_FORWARD_PATH,
        // Older socket holders require "request". They must reject a guarded request before a
        // legacy parser has a chance to strip its invocationId.
        capability ? { ...route, invocation: request } : { ...route, request },
        signal,
        request.method === "screenObserve" || Boolean(capability),
      );
    } catch (error) {
      signal.throwIfAborted();
      getLogger().warn("user device request forward failed", { error });
      throw new Error(FORWARD_FAILED_MESSAGE, { cause: error });
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      if (capability && (response.status === 400 || response.status === 409))
        throw new DesktopDispatchRefusal(
          response.status === 400
            ? "This socket holder cannot verify the approved operation."
            : DISCONNECTED_MESSAGE,
        );
      if (response.status === 409) throw new UserDeviceOfflineError();
      getLogger().warn("user device request forward failed", { status: response.status });
      throw new Error(FORWARD_FAILED_MESSAGE);
    }
    yield* ndjson(response.body, signal);
  }

  async disconnect(
    address: string,
    deviceId: string,
    reason?: UserDeviceRevokeReason,
  ): Promise<void> {
    await this.post(
      address,
      USER_DEVICE_DISCONNECT_PATH,
      { deviceId, reason },
      AbortSignal.timeout(5_000),
    )
      .then((response) => response.body?.cancel())
      .catch((error) => getLogger().warn("user device disconnect forward failed", { error }));
  }

  private post(
    address: string,
    path: typeof USER_DEVICE_FORWARD_PATH | typeof USER_DEVICE_DISCONNECT_PATH,
    body: unknown,
    signal: AbortSignal,
    identifyHostErrors = false,
  ): Promise<Response> {
    return this.fetch(new URL(path, address), {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.secret}`,
        "content-type": "application/json",
        ...(identifyHostErrors ? { [DESKTOP_ERROR_ORIGIN_HEADER]: "1" } : {}),
      },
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
  identifyHostErrors = false,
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
        else {
          const frame = next.value;
          const reported =
            identifyHostErrors && frame && typeof frame === "object" && "error" in frame
              ? { error: frame.error, reportedBy: "desktop" }
              : frame;
          stream.enqueue(encoder.encode(`${JSON.stringify(reported)}\n`));
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : DISCONNECTED_MESSAGE;
        const failure =
          identifyHostErrors && error instanceof DesktopDispatchRefusal
            ? { error: message, reportedBy: "socket-holder" }
            : { error: message };
        stream.enqueue(encoder.encode(`${JSON.stringify(failure)}\n`));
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
