import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { finished } from "node:stream/promises";
import {
  BROWSER_EGRESS_BROWSER_PATH,
  BROWSER_EGRESS_DESKTOP_PATH,
  BrowserEgressHost,
} from "@rakazo/contracts";
import { deadlineSignal, withAbort } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { createWebSocketStream, WebSocket, WebSocketServer } from "ws";
import type { UserDeviceGateway } from "../../computers/host/user-device-protocol.js";
import type { BrowserEgressTicket } from "./browser-egress-ticket.js";
import {
  BROWSER_EGRESS_INTERNAL_PATH,
  BROWSER_EGRESS_SETUP_MS,
  browserEgressTickets,
} from "./browser-egress-ticket.js";

const MAX_FRAME_BYTES = 128 * 1024;
const AUTHORIZATION_MAX_AGE_MS = 60_000;
const LEASE_RECHECK_MARGIN_MS = 10_000;
const LEASE_RECHECK_MIN_DELAY_MS = 1_000;
const TUNNELS_PER_RUN = 32;
const BROWSER_EGRESS_HOST_HEADER = "x-rakazo-egress-host";

type BrowserTicket = Extract<BrowserEgressTicket, { kind: "browser" }>;
type DesktopTicket = Extract<BrowserEgressTicket, { kind: "desktop" }>;
type Upgrade = { request: IncomingMessage; socket: Duplex; head: Buffer };

function accept(wss: WebSocketServer, { request, socket, head }: Upgrade) {
  return new Promise<WebSocket>((resolve, reject) => {
    const closed = () => reject(new Error("WebSocket upgrade closed"));
    socket.once("close", closed);
    wss.handleUpgrade(request, socket, head, (ws) => {
      socket.off("close", closed);
      resolve(ws);
    });
  });
}

function refuse(socket: Duplex, status: string) {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export async function bridgeBrowserEgressStreams(left: Duplex, right: Duplex, signal: AbortSignal) {
  const close = () => {
    left.destroy();
    right.destroy();
  };
  // Once a peer is gone, consume the remaining reads so the other stream can finish closing.
  const drained = Promise.all([
    finished(left, { cleanup: true }).then(() => right.resume()),
    finished(right, { cleanup: true }).then(() => left.resume()),
  ]);
  signal.addEventListener("abort", close, { once: true });
  try {
    if (signal.aborted) close();
    else left.pipe(right).pipe(left);
    await drained;
  } catch {
    close();
  } finally {
    signal.removeEventListener("abort", close);
  }
}

export function openBrowserEgressSocket(url: URL, credential: string, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<WebSocket>((resolve, reject) => {
    const socket = new WebSocket(url, {
      headers: { authorization: `Bearer ${credential}` },
      handshakeTimeout: BROWSER_EGRESS_SETUP_MS,
      maxPayload: MAX_FRAME_BYTES,
      perMessageDeflate: false,
    });
    const abort = () => socket.terminate();
    signal.addEventListener("abort", abort, { once: true });
    socket.on("error", reject);
    socket.once("close", () => {
      signal.removeEventListener("abort", abort);
      reject(new Error("Browser route closed"));
    });
    socket.once("open", () => resolve(socket));
  });
}

/** Browser data stays opaque during the relay. A desktop invitation is single-use and brief. */
export function createBrowserEgressRelay(deps: {
  secret: string;
  address: string;
  devices: Pick<UserDeviceGateway, "request">;
  authorize: (grant: BrowserTicket, host: string) => Promise<number | null>;
  followChanges?: (
    grant: BrowserTicket,
    changed: () => void,
    signal: AbortSignal,
  ) => Promise<unknown>;
}) {
  const tickets = browserEgressTickets(deps.secret);
  const invites = new Map<string, (socket: WebSocket) => void>();
  const active = new Map<string, number>();
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_FRAME_BYTES,
    perMessageDeflate: false,
  });
  const shutdown = new AbortController();

  async function join(upgrade: Upgrade, grant: DesktopTicket, internal: boolean) {
    if (grant.address === deps.address) {
      const receive = invites.get(grant.id);
      if (!receive) return refuse(upgrade.socket, "410 Gone");
      invites.delete(grant.id);
      receive(await accept(wss, upgrade));
      return;
    }
    if (internal) return refuse(upgrade.socket, "404 Not Found");
    const url = new URL(BROWSER_EGRESS_INTERNAL_PATH, grant.address);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const abort = new AbortController();
    const signal = AbortSignal.any([shutdown.signal, abort.signal]);
    const closed = () => abort.abort();
    upgrade.socket.once("close", closed);
    const peer = await openBrowserEgressSocket(url, tickets.sign(grant), signal);
    try {
      if (signal.aborted) return;
      const desktop = await accept(wss, upgrade);
      upgrade.socket.off("close", closed);
      await bridgeBrowserEgressStreams(
        createWebSocketStream(desktop),
        createWebSocketStream(peer),
        signal,
      );
    } finally {
      peer.terminate();
    }
  }

  async function browse(upgrade: Upgrade, grant: BrowserTicket) {
    const requestedHost = BrowserEgressHost.safeParse(
      upgrade.request.headers[BROWSER_EGRESS_HOST_HEADER],
    ).data;
    if (!requestedHost || (grant.hosts.length > 0 && !grant.hosts.includes(requestedHost)))
      return refuse(upgrade.socket, "403 Forbidden");
    const host = requestedHost;
    const count = active.get(grant.runId) ?? 0;
    if (count >= TUNNELS_PER_RUN) return refuse(upgrade.socket, "429 Too Many Requests");
    active.set(grant.runId, count + 1);
    const controller = new AbortController();
    const signal = AbortSignal.any([shutdown.signal, controller.signal]);
    upgrade.socket.once("close", () => controller.abort());
    const id = randomUUID();
    let peer: WebSocket | undefined;
    let joined = false;
    let authorizedUntil = 0;
    let authorizationTimer: ReturnType<typeof setTimeout> | undefined;
    let recheckTimer: ReturnType<typeof setTimeout> | undefined;
    let checking = false;
    let changedDuringCheck = false;

    function fail(stage: string) {
      if (signal.aborted) return;
      getLogger().warn("browser_routing.tunnel_failed", { stage });
      controller.abort();
    }

    function schedule(lease: number, checkedAt: number) {
      authorizedUntil = Math.min(lease, checkedAt + AUTHORIZATION_MAX_AGE_MS);
      clearTimeout(authorizationTimer);
      clearTimeout(recheckTimer);
      const remaining = authorizedUntil - Date.now();
      authorizationTimer = setTimeout(() => controller.abort(), remaining);
      authorizationTimer.unref();
      recheckTimer = setTimeout(
        recheck,
        Math.max(LEASE_RECHECK_MIN_DELAY_MS, remaining - LEASE_RECHECK_MARGIN_MS),
      );
      recheckTimer.unref();
    }

    function recheck() {
      if (signal.aborted) return;
      if (checking) {
        changedDuringCheck = true;
        return;
      }
      checking = true;
      const checkedAt = Date.now();
      void deps.authorize(grant, host).then(
        (lease) => {
          checking = false;
          if (signal.aborted) return;
          if (!lease || Math.min(lease, authorizedUntil) <= Date.now()) {
            controller.abort();
          } else if (changedDuringCheck) {
            changedDuringCheck = false;
            recheck();
          } else {
            schedule(lease, checkedAt);
          }
        },
        () => fail("reauthorization"),
      );
    }
    const setup = deadlineSignal(BROWSER_EGRESS_SETUP_MS, signal);
    let stage = "authorization";
    try {
      const checkedAt = Date.now();
      const lease = await withAbort(deps.authorize(grant, host), setup);
      if (!lease || lease <= Date.now()) return refuse(upgrade.socket, "403 Forbidden");
      signal.throwIfAborted();
      schedule(lease, checkedAt);
      void deps.followChanges?.(grant, recheck, signal).catch(() => fail("approval updates"));
      stage = "desktop connection";
      const ready = new Promise<WebSocket>((resolve) => {
        invites.set(id, (socket) => {
          if (setup.aborted) socket.terminate();
          else {
            joined = true;
            resolve(socket);
          }
        });
      });
      const ticket = tickets.sign({
        kind: "desktop",
        id,
        address: deps.address,
        expiresAt: Date.now() + BROWSER_EGRESS_SETUP_MS,
      });
      const control = (async () => {
        for await (const _ of deps.devices.request(
          grant.userId,
          {
            method: "browserEgress",
            botId: grant.botId,
            runId: grant.runId,
            host,
            approvedHosts: grant.hosts,
            consent: grant.consent,
            ticket,
          },
          signal,
          grant.deviceId,
        )) {
          // The joined socket carries the data. The control request only owns its lifetime.
        }
      })();
      void control.then(
        () => {
          if (!joined) controller.abort();
        },
        () => fail("desktop request"),
      );
      peer = await withAbort(ready, setup);
      signal.throwIfAborted();
      stage = "browser upgrade";
      const browser = await accept(wss, upgrade);
      await bridgeBrowserEgressStreams(
        createWebSocketStream(browser),
        createWebSocketStream(peer),
        signal,
      );
    } catch (error) {
      fail(stage);
      throw error;
    } finally {
      controller.abort();
      clearTimeout(authorizationTimer);
      clearTimeout(recheckTimer);
      invites.delete(id);
      peer?.terminate();
      const remaining = (active.get(grant.runId) ?? 1) - 1;
      if (remaining) active.set(grant.runId, remaining);
      else active.delete(grant.runId);
    }
  }

  return {
    handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
      const path = URL.parse(request.url ?? "", "http://device")?.pathname;
      if (
        path !== BROWSER_EGRESS_BROWSER_PATH &&
        path !== BROWSER_EGRESS_DESKTOP_PATH &&
        path !== BROWSER_EGRESS_INTERNAL_PATH
      )
        return false;

      socket.on("error", () => socket.destroy());
      const grant = tickets.verify(request.headers.authorization);
      if (!grant || shutdown.signal.aborted) {
        refuse(socket, "401 Unauthorized");
        return true;
      }
      const upgrade = { request, socket, head };
      const task =
        path === BROWSER_EGRESS_BROWSER_PATH
          ? grant.kind === "browser" && browse(upgrade, grant)
          : grant.kind === "desktop" && join(upgrade, grant, path === BROWSER_EGRESS_INTERNAL_PATH);
      if (!task) refuse(socket, "403 Forbidden");
      else
        void task.catch(() => {
          if (socket.destroyed) return;
          if (path !== BROWSER_EGRESS_BROWSER_PATH && !shutdown.signal.aborted)
            getLogger().warn("browser_routing.tunnel_failed", { stage: "desktop upgrade" });
          socket.destroy();
        });
      return true;
    },
    close() {
      shutdown.abort();
      wss.close();
    },
  };
}
