import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";

/**
 * Asks a replaced API to stop taking requests and let the chat turns it is running end, for up
 * to RUN_DRAIN_MS, before it exits; SIGTERM hands them back at once. The image's
 * `org.rakazo.run-drain-signal` label names it, so the deploy sends it only to an API that
 * handles it.
 */
export const RUN_DRAIN_SIGNAL = "SIGUSR2";

const isStream = (request: IncomingMessage) =>
  request.headers.accept?.includes("text/event-stream") === true;

// RPC subscriptions also arrive with Accept: */*. Reopening them triggers a burst of catch-up reads.
function isSubscription(request: IncomingMessage) {
  const path = request.url?.split("?", 1)[0];
  return path === "/rpc/notifications/subscribe" || path === "/rpc/threads/subscribe";
}

export function trackConnections(server: Server) {
  const sockets = new Set<Duplex>();
  const streams = new Set<Duplex>();
  const subscriptions = new Set<ServerResponse>();
  const pending = new Set<ServerResponse>();
  let draining = false;
  const forget = (socket: Duplex) => {
    sockets.delete(socket);
    streams.delete(socket);
  };
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => forget(socket));
  });
  server.on("upgrade", (_request, socket: Duplex) => {
    streams.add(socket);
    if (draining) socket.destroy();
  });
  server.on("request", (request: IncomingMessage, response: ServerResponse) => {
    if (isSubscription(request)) {
      if (draining) return response.destroy();
      subscriptions.add(response);
      response.once("close", () => subscriptions.delete(response));
      return;
    }
    if (isStream(request)) {
      streams.add(request.socket);
      if (draining) request.socket.destroy();
      return;
    }
    if (draining) response.shouldKeepAlive = false;
    pending.add(response);
    response.once("close", () => pending.delete(response));
  });

  return async (graceMs: number, staggerSubscriptions = false) => {
    draining = true;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    for (const socket of streams) socket.destroy();
    // Keep the remaining subscriptions live while their clients take turns moving to the new API.
    const live = [...subscriptions];
    live.forEach((response, index) => {
      if (!staggerSubscriptions || index === 0) {
        response.destroy();
        return;
      }
      const timer = setTimeout(() => response.destroy(), (index * graceMs) / live.length);
      response.once("close", () => clearTimeout(timer));
    });
    for (const response of pending) if (!response.headersSent) response.shouldKeepAlive = false;
    const grace = setTimeout(() => {
      for (const socket of sockets) socket.destroy();
    }, graceMs);
    await closed;
    clearTimeout(grace);
  };
}
