import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";

// Only the bridge can authenticate a media stream, after the HTTP upgrade.
const authenticatedMedia = new WeakSet<Duplex | ServerResponse>();
// Authenticated desktop WebSockets are drained by UserDeviceHub during SIGUSR2.
const authenticatedDevices = new WeakSet<Duplex | ServerResponse>();

export function allowPhoneHandover(socket: Duplex): void {
  authenticatedMedia.add(socket);
}

export function allowDeviceDrain(socket: Duplex): void {
  authenticatedDevices.add(socket);
}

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
  return (
    path === "/rpc/notifications/subscribe" ||
    path === "/rpc/notifications/subscribeCalls" ||
    path === "/rpc/threads/subscribe" ||
    path === "/rpc/pages/followSource"
  );
}

function prepareForDrain(response: ServerResponse) {
  if (response.headersSent) return;
  response.shouldKeepAlive = false;
  if (!isSubscription(response.req)) return;

  // Node has no headers-sent event. Only intercept subscriptions still authorizing at shutdown.
  const writeHead = response.writeHead;
  response.writeHead = (...args) => {
    response.writeHead = writeHead;
    Reflect.apply(writeHead, response, args);
    if (response.statusCode === 200) response.destroy();
    return response;
  };
}

export function trackConnections(server: Server) {
  const sockets = new Set<Duplex>();
  const streams = new Set<Duplex | ServerResponse>();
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
  server.prependListener("request", (request: IncomingMessage, response: ServerResponse) => {
    if (isStream(request) && !isSubscription(request)) {
      // A proxy can reuse the socket for a subscription after this response ends.
      streams.add(response);
      response.once("close", () => streams.delete(response));
      if (draining) response.destroy();
      return;
    }
    if (draining) prepareForDrain(response);
    pending.add(response);
    response.once("close", () => {
      pending.delete(response);
      // Node can count a response as idle after end() while its bytes are still buffered.
      if (draining && pending.size === 0) server.closeIdleConnections();
    });
  });

  return async (graceMs: number, deploy?: AbortSignal) => {
    draining = true;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    for (const stream of streams) {
      if (authenticatedMedia.has(stream)) continue;
      if (deploy && !deploy.aborted && authenticatedDevices.has(stream)) continue;
      stream.destroy();
    }
    // Keep the remaining subscriptions live while their clients take turns moving to the new API.
    // These RPCs only start a stream on success. Until then auth may still return a finite error.
    const live = [...pending].filter(
      (response) =>
        response.headersSent &&
        response.statusCode === 200 &&
        !response.writableEnded &&
        isSubscription(response.req),
    );
    const closeNow = () => {
      for (const stream of streams)
        if (authenticatedDevices.has(stream) && !stream.destroyed) stream.destroy();
      for (const response of live)
        if (!response.destroyed && !response.writableEnded) response.destroy();
    };
    deploy?.addEventListener("abort", closeNow, { once: true });
    // Compose replaces replicas with SIGTERM. Leave half its default ten seconds for teardown.
    const spreadMs = deploy ? graceMs : Math.min(graceMs, 5_000);
    live.forEach((response, index) => {
      if (deploy?.aborted || index === 0) {
        response.destroy();
        return;
      }
      const timer = setTimeout(
        () => {
          if (!response.writableEnded) response.destroy();
        },
        (index * spreadMs) / live.length,
      );
      response.once("close", () => clearTimeout(timer));
    });
    for (const response of pending) prepareForDrain(response);
    const grace = setTimeout(() => {
      for (const socket of sockets) socket.destroy();
    }, graceMs);
    await closed;
    deploy?.removeEventListener("abort", closeNow);
    clearTimeout(grace);
  };
}
