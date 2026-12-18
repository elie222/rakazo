import { execFile } from "node:child_process";
import net from "node:net";
import path from "node:path";
import type { Point, Rect } from "./point-geometry.js";
import { contains } from "./point-geometry.js";

export type LinuxDesktop = "hyprland" | "sway" | "x11" | "wayland";

export function linuxDesktop(env: NodeJS.ProcessEnv): LinuxDesktop {
  if (env.HYPRLAND_INSTANCE_SIGNATURE) return "hyprland";
  if (env.SWAYSOCK) return "sway";
  if (env.XDG_SESSION_TYPE === "wayland" || env.WAYLAND_DISPLAY) return "wayland";
  return "x11";
}

export type LinuxWindow = {
  pid: number;
  appId: string;
  title: string;
  frame: Rect;
  layer: number;
  order: number | null;
};

const MAX_WINDOWS = 512;

export function rect(x: unknown, y: unknown, width: unknown, height: unknown): Rect | null {
  const values = [x, y, width, height];
  if (!values.every((value) => typeof value === "number" && Number.isFinite(value))) return null;
  if ((width as number) <= 0 || (height as number) <= 0) return null;
  return { x: x as number, y: y as number, width: width as number, height: height as number };
}

export function hyprlandWindows(clients: unknown, monitors: unknown): LinuxWindow[] {
  if (
    !Array.isArray(clients) ||
    !Array.isArray(monitors) ||
    clients.length > MAX_WINDOWS ||
    monitors.length > 32
  )
    throw new RangeError();
  const shown = new Set<number>();
  const specials = new Set<number>();
  for (const monitor of monitors) {
    const active = monitor?.activeWorkspace?.id;
    const special = monitor?.specialWorkspace?.id;
    if (!Number.isInteger(active)) throw new TypeError();
    shown.add(active);
    if (Number.isInteger(special) && special !== 0) specials.add(special);
  }
  const filled = new Set<unknown>(
    clients.filter((client) => client?.fullscreen).map((client) => client.workspace?.id),
  );
  const windows: LinuxWindow[] = [];
  for (const client of clients) {
    if (client?.mapped === false || client?.hidden === true) continue;
    if (!client || !Number.isInteger(client.workspace?.id)) throw new TypeError();
    const special = specials.has(client.workspace.id);
    if (!special && !client.pinned && !shown.has(client.workspace.id)) continue;
    const frame = rect(client.at?.[0], client.at?.[1], client.size?.[0], client.size?.[1]);
    if (!frame || !Number.isInteger(client.pid) || client.pid <= 0) throw new TypeError();
    const over =
      filled.has(client.workspace.id) &&
      (client.pinned || (client.floating && client.allowedOverFullscreen === true));
    const layer = over ? 4 : client.fullscreen ? 3 : client.pinned ? 2 : client.floating ? 1 : 0;
    windows.push({
      pid: client.pid,
      appId: String(client.class || client.initialClass || ""),
      title: String(client.title ?? ""),
      frame,
      layer: special ? layer + 5 : layer,
      order: null,
    });
  }
  return windows;
}

export type SwayNode = {
  id?: unknown;
  pid?: number;
  app_id?: string | null;
  name?: string | null;
  visible?: boolean;
  focused?: boolean;
  fullscreen_mode?: number;
  rect?: Rect;
  window_rect?: Rect;
  window_properties?: { class?: string };
  nodes?: SwayNode[];
  floating_nodes?: SwayNode[];
};

export function swayWindows(tree: unknown): LinuxWindow[] {
  const windows: LinuxWindow[] = [];
  const walk = (node: SwayNode | undefined, floating: boolean, depth: number) => {
    if (!node || depth > 64 || windows.length >= MAX_WINDOWS) throw new RangeError();
    if (node.visible && (node.pid != null || node.app_id || node.window_properties)) {
      if (!node.pid || !Number.isInteger(node.pid) || node.pid < 0 || !node.rect)
        throw new TypeError();
      const { x, y, width, height } = node.rect;
      const box = node.window_rect;
      const frame = box
        ? rect(x + box.x, y + box.y, box.width, box.height)
        : rect(x, y, width, height);
      if (!frame) throw new TypeError();
      windows.push({
        pid: node.pid,
        appId: String(node.app_id || node.window_properties?.class || ""),
        title: String(node.name ?? ""),
        frame,
        layer: node.fullscreen_mode ? 2 : floating ? 1 : 0,
        order: null,
      });
    }
    for (const child of node.nodes ?? []) walk(child, floating, depth + 1);
    const floats = node.floating_nodes ?? [];
    floats.forEach((child, index) => {
      const before = windows.length;
      walk(child, true, depth + 1);
      for (const window of windows.slice(before)) window.order = floats.length - index;
    });
  };
  walk(tree as SwayNode, false, 0);
  return windows;
}

export function parseStackingList(output: string): number[] {
  const ids = output
    .split("#")[1]
    ?.split(",")
    .map((id) => id.trim());
  if (!ids?.every((id) => /^0x[0-9a-f]{1,8}$/i.test(id) && Number(id) > 0)) return [];
  return ids.map(Number);
}

export function parseXwininfo(output: string) {
  const read = (label: string) => {
    const match = new RegExp(`^\\s*${label}:\\s*(-?\\d+)`, "m").exec(output);
    return match ? Number(match[1]) : undefined;
  };
  const frame = rect(
    read("Absolute upper-left X"),
    read("Absolute upper-left Y"),
    read("Width"),
    read("Height"),
  );
  const state = /^\s*Map State:\s*(IsViewable|IsUnmapped|IsUnviewable)/m.exec(output)?.[1];
  if (!frame || !state) throw new TypeError();
  return { frame, viewable: state === "IsViewable" };
}

export function parseXprop(output: string): { pid?: number; appId?: string; title?: string } {
  const pid = /_NET_WM_PID\(CARDINAL\) = (\d+)/.exec(output)?.[1];
  const wmClass = /WM_CLASS\(STRING\) = "[^"]*", "([^"]*)"/.exec(output)?.[1];
  const title = /_NET_WM_NAME\(UTF8_STRING\) = "((?:[^"\\]|\\.)*)"/.exec(output)?.[1];
  return {
    ...(pid ? { pid: Number(pid) } : {}),
    ...(wmClass ? { appId: wmClass } : {}),
    ...(title ? { title: title.replace(/\\(.)/g, "$1") } : {}),
  };
}

export function topmostAt(
  windows: readonly LinuxWindow[],
  point: Point,
  ownPids: ReadonlySet<number>,
): { window: LinuxWindow; ambiguous: boolean } | null {
  const under = windows.filter(
    (window) => !ownPids.has(window.pid) && contains(window.frame, point),
  );
  if (!under.length) return null;
  const top = Math.max(...under.map((window) => window.layer));
  const layer = under.filter((window) => window.layer === top);
  if (layer.length === 1) return { window: layer[0]!, ambiguous: false };
  if (layer.some((window) => window.order === null)) return { window: layer[0]!, ambiguous: true };
  const sorted = [...layer].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  return { window: sorted[0]!, ambiguous: sorted[0]!.order === sorted[1]!.order };
}

export function toolOptions(signal: AbortSignal) {
  return {
    signal,
    timeout: 3_000,
    env: {
      PATH: process.env.PATH,
      DISPLAY: process.env.DISPLAY,
      XAUTHORITY: process.env.XAUTHORITY,
      HOME: process.env.HOME,
      SWAYSOCK: process.env.SWAYSOCK,
      HYPRLAND_INSTANCE_SIGNATURE: process.env.HYPRLAND_INSTANCE_SIGNATURE,
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
      WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY,
      LC_ALL: "C.UTF-8",
    },
  };
}

export function run(file: string, args: string[], signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { ...toolOptions(signal), timeout: 1_000, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

const MAGIC = Buffer.from("i3-ipc");
const HEADER = MAGIC.length + 8;
const MAX_MESSAGE = 8 * 1024 * 1024;
export const SWAY_RUN = 0;
export const SWAY_TREE = 4;

export function swayMessage(type: number, payload: string): Buffer {
  const body = Buffer.from(payload);
  const header = Buffer.alloc(HEADER);
  MAGIC.copy(header);
  header.writeUInt32LE(body.length, MAGIC.length);
  header.writeUInt32LE(type, MAGIC.length + 4);
  return Buffer.concat([header, body]);
}

export function swayReader(onMessage: (type: number, payload: string) => void) {
  let buffer = Buffer.alloc(0);
  return (chunk: Buffer): boolean => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= HEADER) {
      const length = buffer.readUInt32LE(MAGIC.length);
      if (!buffer.subarray(0, MAGIC.length).equals(MAGIC) || length > MAX_MESSAGE) return false;
      if (buffer.length < HEADER + length) break;
      const type = buffer.readUInt32LE(MAGIC.length + 4);
      const payload = buffer.subarray(HEADER, HEADER + length).toString("utf8");
      buffer = buffer.subarray(HEADER + length);
      onMessage(type, payload);
    }
    return true;
  };
}

function exchange(
  file: string,
  request: Buffer | string,
  signal: AbortSignal,
  onData: (chunk: Buffer, done: (reply: string) => void) => boolean,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(file, () => socket.write(request));
    const abort = () => socket.destroy();
    const done = (reply: string) => {
      resolve(reply);
      socket.destroy();
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    socket.on("data", (chunk) => {
      if (!onData(chunk, done)) socket.destroy();
    });
    socket.on("error", reject);
    socket.on("end", () => onData(Buffer.alloc(0), done));
    socket.on("close", () => {
      signal.removeEventListener("abort", abort);
      reject(new Error("closed"));
    });
  });
}

export function hyprctl(
  request: string,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const file = path.join(
    env.XDG_RUNTIME_DIR ?? "",
    "hypr",
    env.HYPRLAND_INSTANCE_SIGNATURE ?? "",
    ".socket.sock",
  );
  const chunks: Buffer[] = [];
  let size = 0;
  return exchange(file, request, signal, (chunk, done) => {
    if (!chunk.length) done(Buffer.concat(chunks).toString("utf8"));
    chunks.push(chunk);
    size += chunk.length;
    return size <= MAX_MESSAGE;
  });
}

export async function swaymsg(
  type: number,
  payload: string,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
): Promise<unknown> {
  let finish: (reply: string) => void = () => {};
  const read = swayReader((_type, reply) => finish(reply));
  const reply = JSON.parse(
    await exchange(env.SWAYSOCK ?? "", swayMessage(type, payload), signal, (chunk, done) => {
      finish = done;
      return read(chunk);
    }),
  );
  if (type === SWAY_RUN && !(Array.isArray(reply) && reply.every((item) => item?.success)))
    throw new Error(`sway refused: ${payload.slice(0, 300)}`);
  return reply;
}

export async function x11Stack(
  point: Point | null,
  signal: AbortSignal,
  exec: typeof run = run,
): Promise<LinuxWindow[] | null> {
  const stacking = parseStackingList(
    await exec("xprop", ["-root", "_NET_CLIENT_LIST_STACKING"], signal),
  );
  if (!stacking.length || stacking.length > MAX_WINDOWS) return null;
  const windows: LinuxWindow[] = [];
  for (const id of stacking.reverse()) {
    const { viewable, frame } = parseXwininfo(await exec("xwininfo", ["-id", String(id)], signal));
    if (!viewable || (point && !contains(frame, point))) continue;
    const { pid, appId, title } = parseXprop(
      await exec("xprop", ["-id", String(id), "_NET_WM_PID", "WM_CLASS", "_NET_WM_NAME"], signal),
    );
    if (!pid || !appId || windows.length >= 64) return null;
    if (pid === process.pid) continue;
    windows.push({ pid, appId, title: title ?? "", frame, layer: 0, order: windows.length });
    if (point) break;
  }
  return windows;
}
