import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { createWebSocketStream, WebSocketServer } from "ws";

const server = new WebSocketServer({
  noServer: true,
  clientTracking: false,
  maxPayload: 2 ** 20 + 5,
});

export function acceptComputerStream(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  serve: (stream: Duplex, signal: AbortSignal) => Promise<void>,
) {
  server.handleUpgrade(request, socket, head, (ws) => {
    const stream = createWebSocketStream(ws);
    const controller = new AbortController();
    // A dead proxy cannot send a close frame. Stop renewing control if the client disappears.
    let alive = true;
    ws.on("pong", () => {
      alive = true;
    });
    const heartbeat = setInterval(() => {
      if (!alive) return close();
      alive = false;
      ws.ping();
    }, 15_000);
    const close = () => {
      clearInterval(heartbeat);
      controller.abort();
      ws.terminate();
    };
    ws.once("close", close);
    stream.on("error", close);
    void serve(stream, controller.signal).then(close, close);
  });
}
