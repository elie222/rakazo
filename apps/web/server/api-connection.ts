import http from "node:http";
import https from "node:https";
import type { Socket } from "node:net";

const NOT_ACCEPTED = new Set(["ECONNREFUSED", "EHOSTUNREACH"]);
const RETRY_DELAYS_MS = [50, 200, 500];

type OnConnection = (error: Error | null, socket: Socket) => void;

/**
 * Opens a connection to the API, trying again briefly when nothing accepts it: an API process that
 * is stopping refuses connections while another one behind the same address takes them. Nothing of
 * a request is sent before its connection opens, so no request can arrive twice.
 *
 * Not `retry` from `@rakazo/core`: Vite's config loads this file, and Node cannot resolve that
 * module's own imports there.
 */
export function connectToApi(open: () => Socket, onConnection: OnConnection, failures = 0): void {
  const socket = open();
  let connected = false;
  socket.once("connect", () => {
    connected = true;
    onConnection(null, socket);
  });
  // Stays attached: a TLS socket can fail right after connecting, before its request listens.
  socket.once("error", (error: NodeJS.ErrnoException) => {
    if (connected) return;
    const delay = NOT_ACCEPTED.has(error.code ?? "") ? RETRY_DELAYS_MS[failures] : undefined;
    if (delay === undefined) onConnection(error, socket);
    else setTimeout(() => connectToApi(open, onConnection, failures + 1), delay);
  });
}

/** An agent for requests to the API that connects with {@link connectToApi}. */
export function apiAgent(target: URL, options?: http.AgentOptions): http.Agent {
  const agent = new (target.protocol === "https:" ? https : http).Agent(options);
  const open = agent.createConnection.bind(agent);
  agent.createConnection = (connection, onCreate) => {
    connectToApi(
      () => open(connection) as Socket,
      (error, socket) => onCreate?.(error, socket),
    );
    return undefined;
  };
  return agent;
}
