import type { BrowserEgressConsentProof } from "@rakazo/contracts";
import { BROWSER_EGRESS_DESKTOP_PATH, USER_DEVICE_CONNECT_PATH } from "@rakazo/contracts";
import { secureHttpOrigin } from "@rakazo/contracts/network-host";
import type { Logger } from "@rakazo/logging";
import { bestEffort, redactSensitiveText } from "@rakazo/logging";
import WebSocket, { createWebSocketStream } from "ws";
import {
  BrowserEgressRefusedError,
  connectBrowserEgressDestination,
} from "../../computers/host/browser-egress-destination.js";
import type {
  HostComputerFrame,
  HostComputerRequest,
} from "../../computers/host/host-computer-protocol.js";
import {
  HOST_COMPUTER_MAX_BYTES,
  hostComputerRequestPool,
  isHostComputerLifecycle,
} from "../../computers/host/host-computer-protocol.js";
import type { HostComputerCall } from "../../computers/host/host-computer-runner.js";
import { createHostComputerRunner } from "../../computers/host/host-computer-runner.js";
import type {
  UserDeviceClientMessage,
  UserDeviceRevokeReason,
} from "../../computers/host/user-device-protocol.js";
import {
  USER_DEVICE_REVOKED_HEADER,
  userDeviceRevokeReason,
  userDeviceServerMessage,
} from "../../computers/host/user-device-protocol.js";
import type { HostScreen } from "../../computers/screens/host-screen.js";
import { bridgeBrowserEgressStreams, openBrowserEgressSocket } from "./browser-egress-relay.js";

/** One frame or request plus its small envelope, in either direction. */
export const USER_DEVICE_MAX_MESSAGE_BYTES = HOST_COMPUTER_MAX_BYTES + 4096;
const PING_INTERVAL_MS = 30_000;
const BUSY_MESSAGE = "Local computer is busy. Try again shortly.";
const NOT_ALLOWED_MESSAGE =
  'Not allowed on this computer. In the desktop app, open Settings → Computers and turn on "Let bots use this computer".';

export interface UserDeviceClientOptions {
  serverUrl: string;
  /** Configured access-proxy authentication for this destination, refreshed on reconnect. */
  serverHeaders?: (url: string) => Record<string, string>;
  token: string;
  root: string;
  /** Drives this computer's apps. Dedicated to this client and closed with it. */
  screen?: HostScreen;
  /** The server revoked the device or rejected its token. The client has already stopped. */
  onRevoked: (reason?: UserDeviceRevokeReason) => void;
  /** Whether this computer lets the server's bots run anything. Asked before every request. */
  authorize: (lifecycle?: boolean) => Promise<boolean>;
  /** Sites separately confirmed in the native UI for this paired account. */
  browserEgress?: (
    botId: string,
    approvedHosts: readonly string[],
    consent: BrowserEgressConsentProof,
  ) => Promise<
    | {
        hosts: ReadonlySet<string>;
        signal: AbortSignal;
      }
    | undefined
  >;
  retryMs?: { min: number; max: number };
  pingMs?: number;
  /** Records why the connection opened and dropped. Never receives tokens, URLs or commands. */
  logger?: Logger;
}

/**
 * Connects outbound to a Rakazo server so its bots can use this computer. The server never
 * connects in. Runs only while started; `close` stops every command and the connection, and
 * `cancelAll` stops every command and refuses requests still waiting on `authorize`.
 */
export function startUserDeviceClient(options: UserDeviceClientOptions) {
  if (secureHttpOrigin(options.serverUrl) === null)
    throw new Error("Local computer access requires HTTPS or loopback");
  const retry = options.retryMs ?? { min: 1_000, max: 60_000 };
  const url = new URL(USER_DEVICE_CONNECT_PATH, options.serverUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const runner = createHostComputerRunner({
    root: options.root,
    screen: options.screen,
    async browserEgressStatus({ botId, approvedHosts, consent }) {
      const grant = await options.browserEgress?.(botId, approvedHosts, consent);
      return grant && !grant.signal.aborted ? [...grant.hosts] : null;
    },
    async browserEgress(request, signal) {
      const grant = await options.browserEgress?.(
        request.botId,
        request.approvedHosts,
        request.consent,
      );
      if (!grant)
        throw new BrowserEgressRefusedError("Browser routing needs approval on your computer");
      const linked = AbortSignal.any([signal, grant.signal]);
      const tcp = await connectBrowserEgressDestination(request.host, grant.hosts, linked);
      const localClosed = new AbortController();
      const closed = () => localClosed.abort();
      tcp.on("error", closed);
      tcp.once("close", closed);
      try {
        const connected = AbortSignal.any([linked, localClosed.signal]);
        const join = new URL(BROWSER_EGRESS_DESKTOP_PATH, url);
        const relay = await openBrowserEgressSocket(join, request.ticket, connected);
        tcp.off("error", closed);
        tcp.off("close", closed);
        await bridgeBrowserEgressStreams(tcp, createWebSocketStream(relay), linked);
      } finally {
        tcp.destroy();
      }
    },
  });
  runner.setEnabled(true);
  const pingMs = options.pingMs ?? PING_INTERVAL_MS;
  let stopped = false;
  let endedHere: "stopped" | "revoked" | undefined;
  let attempt = 0;
  let socket: WebSocket | undefined;
  let reconnectTimer: NodeJS.Timeout | undefined;
  let refuseWaiting: (() => void) | undefined;
  let failedAttempts = 0;
  // Repeating an offline failure on every retry would rotate the original drop out of the log.
  const loggedFailures = new Set<string>();

  function stop() {
    if (stopped) return;
    endedHere ??= "stopped";
    stopped = true;
    clearTimeout(reconnectTimer);
    // Between retries there is no socket left to report how long this computer was offline.
    if (!socket && failedAttempts)
      options.logger?.info("device connection abandoned", {
        closedBy: endedHere,
        failedAttempts,
      });
    runner.close();
    socket?.terminate();
    if (options.screen) void bestEffort("close the device screen driver", options.screen.close());
  }

  function cancelAll() {
    if (stopped) return;
    refuseWaiting?.();
    runner.setEnabled(false);
    runner.setEnabled(true);
  }

  function revoked(reason?: UserDeviceRevokeReason) {
    if (stopped) return;
    endedHere = "revoked";
    stop();
    options.onRevoked(reason);
  }

  function scheduleReconnect() {
    if (stopped) return;
    // Full jitter keeps many devices from reconnecting in lockstep after a server restart.
    const ceiling = Math.min(retry.max, retry.min * 2 ** attempt);
    attempt += 1;
    reconnectTimer = setTimeout(connect, retry.min / 2 + Math.random() * ceiling);
    reconnectTimer.unref();
  }

  function connect() {
    if (stopped) return;
    const ws = new WebSocket(url, {
      headers: { ...options.serverHeaders?.(url.href), authorization: `Bearer ${options.token}` },
      maxPayload: USER_DEVICE_MAX_MESSAGE_BYTES,
      handshakeTimeout: 15_000,
      followRedirects: false,
      perMessageDeflate: false,
    });
    socket = ws;
    const calls = new Map<
      string,
      { call: HostComputerCall; cancelled: boolean; settled: boolean }
    >();
    const authorizing = new Set<string>();
    let alive = true;
    let openedAt = 0;
    let lastHeardAt = 0;
    let endedBy: "remote" | "ping-timeout" | "server-rejected" = "remote";
    let ping: NodeJS.Timeout | undefined;
    const unopened: (() => void)[] = [];
    let failure = "";
    const note = (write: () => void) => (openedAt ? write() : unopened.push(write));
    refuseWaiting = () => {
      for (const id of authorizing)
        void send(id, { error: NOT_ALLOWED_MESSAGE }).catch(() => undefined);
      authorizing.clear();
    };

    ws.on("unexpected-response", (request, response) => {
      endedBy = "server-rejected";
      failure += `status ${response.statusCode};`;
      note(() =>
        options.logger?.warn("device connection rejected", { status: response.statusCode }),
      );
      request.destroy();
      ws.terminate();
      if (response.statusCode === 401)
        revoked(
          userDeviceRevokeReason.safeParse(response.headers[USER_DEVICE_REVOKED_HEADER]).data,
        );
    });
    ws.on("open", () => {
      openedAt = Date.now();
      lastHeardAt = openedAt;
      options.logger?.info("device connection opened", { failedAttempts });
      failedAttempts = 0;
      loggedFailures.clear();
      // A silent network drop otherwise leaves the device looking connected for hours.
      ping = setInterval(() => {
        if (!alive) {
          endedBy = "ping-timeout";
          options.logger?.warn("device connection ping timed out", {
            silentMs: Date.now() - lastHeardAt,
          });
          ws.terminate();
          return;
        }
        alive = false;
        ws.ping();
      }, pingMs);
      ping.unref();
    });
    ws.on("pong", () => {
      alive = true;
      lastHeardAt = Date.now();
    });
    // "close" follows and reconnects.
    ws.on("error", (error: NodeJS.ErrnoException) => {
      failure += `${error.code ?? error.message};`;
      note(() =>
        options.logger?.warn("device connection error", {
          code: error.code,
          detail: redactSensitiveText(error.message),
        }),
      );
    });
    ws.on("close", (code, reason) => {
      clearInterval(ping);
      const closedBy = endedHere ?? endedBy;
      if (!openedAt) failedAttempts += 1;
      const signature = `${closedBy} ${code} ${failure}`;
      const repeated = !openedAt && !endedHere && loggedFailures.has(signature);
      // The cap bounds failures whose message differs on every attempt.
      if (!repeated && (openedAt || endedHere || loggedFailures.size < 10)) {
        if (!openedAt) loggedFailures.add(signature);
        for (const write of unopened) write();
        options.logger?.info("device connection closed", {
          code,
          reason: redactSensitiveText(reason.toString()),
          // "remote" is the server or the network; code 1006 means no close frame arrived.
          closedBy,
          openMs: openedAt ? Date.now() - openedAt : undefined,
          silentMs: openedAt ? Date.now() - lastHeardAt : undefined,
          abortedCalls: calls.size,
          failedAttempts: openedAt ? undefined : failedAttempts,
        });
      }
      // A lost response is never retried, so in-flight work stops with the connection.
      for (const { call } of calls.values()) call.abort();
      calls.clear();
      if (socket === ws) {
        socket = undefined;
        refuseWaiting = undefined;
      }
      if (openedAt && Date.now() - openedAt >= PING_INTERVAL_MS) attempt = 0;
      scheduleReconnect();
    });
    ws.on("message", (data, isBinary) => {
      alive = true;
      lastHeardAt = Date.now();
      if (isBinary) return;
      let message: ReturnType<typeof userDeviceServerMessage.parse>;
      try {
        const parsed = userDeviceServerMessage.safeParse(JSON.parse(data.toString()));
        if (!parsed.success) return;
        message = parsed.data;
      } catch {
        return;
      }
      if (message.type === "revoked") {
        revoked(message.reason);
        return;
      }
      if (message.type === "cancel") {
        authorizing.delete(message.id);
        const entry = calls.get(message.id);
        if (entry) {
          entry.cancelled = true;
          entry.call.abort();
        }
        return;
      }
      if (calls.has(message.id) || authorizing.has(message.id)) return;
      void handle(message.id, message.request);
    });

    function send(id: string, frame: HostComputerFrame<unknown>) {
      const entry = calls.get(id);
      let body = JSON.stringify({ type: "frame", id, frame } satisfies UserDeviceClientMessage);
      if (Buffer.byteLength(body) > USER_DEVICE_MAX_MESSAGE_BYTES) {
        frame = { error: "Local computer response is too large" };
        body = JSON.stringify({ type: "frame", id, frame } satisfies UserDeviceClientMessage);
        entry?.call.abort();
      }
      if (entry && ("done" in frame || "error" in frame)) entry.settled = true;
      return new Promise<void>((resolve, reject) => {
        if (ws.readyState !== WebSocket.OPEN) {
          reject(new Error("Local computer disconnected"));
          return;
        }
        ws.send(body, (error) => (error ? reject(error) : resolve()));
      });
    }

    async function handle(id: string, request: HostComputerRequest) {
      authorizing.add(id);
      const pool = hostComputerRequestPool(request);
      const allowed =
        pool === "command"
          ? await options.authorize(isHostComputerLifecycle(request)).catch(() => false)
          : options.browserEgress !== undefined;
      if (!authorizing.delete(id) || socket !== ws) return;
      if (!allowed) {
        await send(id, { error: NOT_ALLOWED_MESSAGE }).catch(() => undefined);
        return;
      }
      const call = runner.begin(pool);
      if (!call) {
        await send(id, { error: BUSY_MESSAGE }).catch(() => undefined);
        return;
      }
      const entry = { call, cancelled: false, settled: false };
      calls.set(id, entry);
      try {
        const outcome = await call.run(request, {
          open() {},
          write: (frame) => (call.signal.aborted ? undefined : send(id, frame)),
        });
        let refusal: string | undefined;
        if (outcome === "invalid") refusal = "Local computer request is invalid";
        else if (outcome === "busy") refusal = BUSY_MESSAGE;
        else if (outcome === "disabled" || call.signal.aborted)
          refusal = "Local computer operation stopped";
        if (refusal && !entry.cancelled && !entry.settled) await send(id, { error: refusal });
      } catch {
        /* The connection closed; the server fails the request. */
      } finally {
        call.end();
        if (calls.get(id) === entry) calls.delete(id);
      }
    }
  }

  connect();
  return { close: stop, cancelAll };
}

export type UserDeviceClient = ReturnType<typeof startUserDeviceClient>;
