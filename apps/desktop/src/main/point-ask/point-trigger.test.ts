import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, describe, expect, it, vi } from "vitest";
import { swayMessage, swayReader } from "./linux.js";
import { lineReader, startPointTrigger } from "./point-trigger.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function server(file: string) {
  const sockets: net.Socket[] = [];
  const received: Buffer[] = [];
  const first = deferred<net.Socket>();
  const listening = net.createServer((socket) => {
    sockets.push(socket);
    socket.on("data", (chunk) => received.push(chunk));
    socket.on("error", () => {});
    first.resolve(socket);
  });
  await new Promise<void>((resolve) => listening.listen(file, resolve));
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy();
    listening.close();
  });
  return { first: first.promise, received };
}

function runtimeDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "rk-trigger-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function swayCommands(chunks: Buffer[]) {
  const seen: [number, string][] = [];
  swayReader((type, payload) => seen.push([type, payload]))(Buffer.concat(chunks));
  return seen;
}

describe("startPointTrigger", () => {
  it("opens the picker from Hyprland's event socket without starting a process per press", async () => {
    const dir = runtimeDir();
    mkdirSync(path.join(dir, "hypr", "sig"), { recursive: true });
    const hypr = await server(path.join(dir, "hypr", "sig", ".socket2.sock"));
    const runs: string[] = [];
    let presses = 0;
    let enabled = true;
    const trigger = startPointTrigger({
      desktop: "hyprland",
      env: { XDG_RUNTIME_DIR: dir, HYPRLAND_INSTANCE_SIGNATURE: "sig" },
      pid: 4242,
      command: "rakazo --point-ask",
      accelerator: () => (enabled ? "Control+Alt+Space" : null),
      activate: () => void presses++,
      hyprctl: async (request) => runs.push(request),
    });
    const socket = await hypr.first;
    await vi.waitFor(() => expect(runs).toEqual(["/eval rakazo_point = 4242"]));

    socket.write("activewindow>>firefox,Page\ncustom>>rakazo:other\ncustom>>rakazo:poi");
    socket.write("nt-ask\n");
    await vi.waitFor(() => expect(presses).toBe(1));

    enabled = false;
    socket.write("custom>>rakazo:point-ask\nconfigreloaded>>\n");
    await vi.waitFor(() => expect(runs[1]).toBe("/eval rakazo_point = 4242"));
    expect(presses).toBe(1);
    trigger?.stop();
    expect(runs[2]).toBe("/eval rakazo_point = nil");
  });

  it("binds the shortcut in Sway while running and hands it back to the launch command on quit", async () => {
    const file = path.join(runtimeDir(), "sway.sock");
    const sway = await server(file);
    let accelerator: string | null = "Control+Alt+Space";
    const heard = deferred();
    let presses = 0;
    const press = swayMessage(
      0x80000005,
      JSON.stringify({ change: "run", binding: { command: "nop rakazo:point-ask" } }),
    );
    const trigger = startPointTrigger({
      desktop: "sway",
      env: { SWAYSOCK: file },
      pid: 1,
      command: "rakazo --point-ask",
      accelerator: () => accelerator,
      activate: () => {
        presses++;
        heard.resolve();
      },
      hyprctl: async () => {},
    });
    const socket = await sway.first;
    await vi.waitFor(() => expect(swayCommands(sway.received)).toHaveLength(2));
    socket.write(
      Buffer.concat([
        swayMessage(0x80000005, JSON.stringify({ change: "run", binding: { command: "nop x" } })),
        press,
      ]),
    );
    await heard.promise;
    accelerator = null;
    socket.write(
      Buffer.concat([press, swayMessage(0x80000000, JSON.stringify({ change: "reload" }))]),
    );
    await vi.waitFor(() => expect(swayCommands(sway.received)).toHaveLength(3));
    accelerator = "Super+P";
    trigger?.rebind();
    trigger?.stop();
    await new Promise((resolve) => socket.once("end", resolve));
    const closed = new Promise((resolve) => socket.once("close", resolve));
    socket.end(press);
    await closed;
    expect(presses).toBe(1);
    expect(swayCommands(sway.received)).toEqual([
      [2, '["binding","workspace"]'],
      [0, "bindsym --no-warn Ctrl+Alt+space nop rakazo:point-ask"],
      [0, "unbindsym --no-warn Ctrl+Alt+space"],
      [0, "bindsym --no-warn Super+p nop rakazo:point-ask"],
      [0, "bindsym --no-warn Super+p exec rakazo --point-ask"],
    ]);
  });
});

describe("readers", () => {
  it("rejects a stream that is not Sway IPC or a line that never ends", () => {
    expect(swayReader(() => {})(Buffer.from("not-ipc-at-all"))).toBe(false);
    const read = lineReader(() => {});
    expect(read("x".repeat(1024 * 1024))).toBe(true);
    expect(read("x")).toBe(false);
  });
});
