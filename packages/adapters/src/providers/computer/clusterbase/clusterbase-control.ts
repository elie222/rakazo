import { once } from "node:events";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Sandbox, Terminal } from "@clusterbase/sdk";
import { TERMINAL_INPUT, TERMINAL_RESIZE } from "@rakazo/contracts";
import { abortableDelay } from "@rakazo/core";
import WebSocket, { createWebSocketStream } from "ws";
import { workspaceCwd } from "../../../computers/screens/computer-support.js";
import { ByteReader } from "../../../storage/home-archive.js";

export async function desktopControl(sandbox: Sandbox, stream: Duplex, signal: AbortSignal) {
  const lease = await sandbox.desktop.acquireControl({ ttlSeconds: 45, signal });
  const lifetime = new AbortController();
  const active = AbortSignal.any([signal, lifetime.signal]);
  try {
    active.throwIfAborted();
    const socket = new WebSocket(new URL("/websockify", lease.endpoint), "binary", {
      headers: { authorization: `Bearer ${lease.token}` },
      handshakeTimeout: 5000,
      signal: active,
    });
    try {
      await once(socket, "open", { signal: active });
      const screen = createWebSocketStream(socket);
      async function renew() {
        while (!active.aborted) {
          await abortableDelay(20_000, active);
          active.throwIfAborted();
          await lease.renew({ signal: active, timeoutMs: 5000 });
        }
      }
      await Promise.race([pipeline(stream, screen, stream, { signal: active }), renew()]);
    } finally {
      lifetime.abort();
      socket.terminate();
    }
  } finally {
    await lease.release({ timeoutMs: 5000 });
  }
}

// The Rakazo terminal sends a kind and big-endian length before each payload.
// WebSocket messages may contain a partial frame or several complete frames.
export async function terminalInput(
  source: AsyncIterable<Uint8Array>,
  terminal: Pick<Terminal, "write" | "resize">,
  signal: AbortSignal,
) {
  const reader = new ByteReader(source, signal);
  try {
    while (!(await reader.atEnd())) {
      const header = await reader.read(5);
      const size = header.readUInt32BE(1);
      if (header[0] === TERMINAL_RESIZE && size === 4) {
        const data = await reader.read(size);
        await terminal.resize({ cols: data.readUInt16BE(0), rows: data.readUInt16BE(2) });
        continue;
      }
      if (header[0] !== TERMINAL_INPUT || size > 1024 * 1024)
        throw new Error("Invalid terminal frame");
      const data = await reader.read(size);
      for (let start = 0; start < size; start += 32_768) {
        signal.throwIfAborted();
        await terminal.write(data.subarray(start, start + 32_768));
      }
    }
  } finally {
    await reader.close();
  }
}

export async function terminalControl(
  sandbox: Sandbox,
  stream: Duplex,
  signal: AbortSignal,
  cwd?: string,
) {
  const terminal = await sandbox.terminals.start("/bin/sh", {
    args: [
      "-c",
      // The standard desktop starts with a root-owned workspace. Never recurse into guest files.
      "chown -h --from=root cluster-desktop /workspace && exec /usr/sbin/runuser -u cluster-desktop -- env TERM=xterm-256color DISPLAY=:99 /bin/bash -i",
    ],
    cwd: workspaceCwd("/workspace", cwd),
    rows: 24,
    cols: 80,
    signal,
  });
  let exited = false;
  async function* output() {
    for await (const event of terminal) {
      if (event.type === "exit") {
        exited = true;
        return;
      }
      yield event.data;
    }
  }
  try {
    await Promise.race([
      terminalInput(stream, terminal, signal),
      pipeline(output(), stream, { signal }),
    ]);
  } finally {
    terminal.detach();
    if (!exited) await sandbox.terminals.terminate(terminal.id, { timeoutMs: 5000 });
  }
}
