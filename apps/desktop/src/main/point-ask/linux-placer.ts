import { execFile } from "node:child_process";
import { pollUntil } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import type { LinuxDesktop, SwayNode } from "./linux.js";
import { hyprctl, rect, SWAY_RUN, SWAY_TREE, swaymsg, toolOptions } from "./linux.js";
import type { Point, Rect } from "./point-geometry.js";
import { contains, PLACED_SLACK } from "./point-geometry.js";

type Placement = { kind: "overlay" | "floating"; rect: Rect; display: Rect; focus: boolean };

type Found = { id: string; frame: Rect };

const TITLES = "^Rakazo Point( and Ask)? [0-9.]+$";
export const HYPRLAND_RULE = `hl.window_rule({ name = "rakazo-point", match = { title = "${TITLES}" }, float = true, pin = true, no_blur = true, no_dim = true, no_shadow = true, no_anim = true, border_size = 0, rounding = 0 })`;
export const SWAY_RULE = `for_window [title="${TITLES}"] floating enable, border none`;

const PROPS: [string, string][] = [
  ["border_size", "0"],
  ["no_shadow", "1"],
  ["rounding", "0"],
  ["no_anim", "1"],
  ["no_blur", "1"],
  ["no_dim", "1"],
];

export function grim(rect: Rect, signal: AbortSignal): Promise<Buffer> {
  const { x, y, width, height } = whole(rect);
  return new Promise((resolve, reject) => {
    execFile(
      "grim",
      ["-l", "0", "-g", `${x},${y} ${width}x${height}`, "-"],
      { ...toolOptions(signal), encoding: "buffer", maxBuffer: 256 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

function whole(rect: Rect) {
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.max(1, Math.round(rect.width)),
    height: Math.max(1, Math.round(rect.height)),
  };
}

function logicalMonitors(monitors: unknown): Rect[] {
  if (!Array.isArray(monitors)) return [];
  return monitors.flatMap((monitor): Rect[] => {
    const { x, y, width, height, scale, transform } = monitor ?? {};
    if (![x, y, width, height, scale].every(Number.isFinite) || scale <= 0) return [];
    const turned = Number.isInteger(transform) && transform % 2 === 1;
    return [
      {
        x,
        y,
        width: (turned ? height : width) / scale,
        height: (turned ? width : height) / scale,
      },
    ];
  });
}

export function toLayout(rect: Rect, display: Rect, monitors: unknown): Rect {
  const list = logicalMonitors(monitors);
  const centre = { x: display.x + display.width / 2, y: display.y + display.height / 2 };
  const monitor =
    list.find(
      (candidate) =>
        Math.abs(candidate.x - display.x) <= 1 && Math.abs(candidate.y - display.y) <= 1,
    ) ?? list.find((candidate) => contains(candidate, centre));
  if (!monitor) return rect;
  const kx = monitor.width / display.width;
  const ky = monitor.height / display.height;
  return {
    x: monitor.x + (rect.x - display.x) * kx,
    y: monitor.y + (rect.y - display.y) * ky,
    width: rect.width * kx,
    height: rect.height * ky,
  };
}

export function fromLayoutRect(
  rect: Rect,
  displays: readonly { bounds: Rect }[],
  monitors: unknown,
  at: Point = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 },
): Rect | null {
  for (const { bounds } of displays) {
    const area = toLayout(bounds, bounds, monitors);
    if (!contains(area, at)) continue;
    const kx = bounds.width / area.width;
    const ky = bounds.height / area.height;
    return {
      x: bounds.x + (rect.x - area.x) * kx,
      y: bounds.y + (rect.y - area.y) * ky,
      width: rect.width * kx,
      height: rect.height * ky,
    };
  }
  return null;
}

export function fromLayout(
  at: unknown,
  displays: readonly { bounds: Rect }[],
  monitors: unknown,
): Point | null {
  const { x, y } = (at ?? {}) as { x?: unknown; y?: unknown };
  if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x + y)) return null;
  const point = fromLayoutRect({ x, y, width: 0, height: 0 }, displays, monitors);
  return point && { x: Math.floor(point.x), y: Math.floor(point.y) };
}

export function hyprlandCommands(
  window: Found,
  rect: Rect,
  focus: boolean,
  lua: boolean,
  cursor?: unknown,
) {
  const at = `address:${window.id}`;
  const { x, y, width, height } = whole(rect);
  const back = focus ? hyprlandWarp(cursor, lua) : null;
  if (!lua)
    return [
      `setfloating ${at}`,
      ...PROPS.map(([prop, value]) => `setprop ${at} ${prop} ${value}`),
      `resizewindowpixel exact ${width} ${height},${at}`,
      `movewindowpixel exact ${x} ${y},${at}`,
      ...(focus ? [`focuswindow ${at}`] : []),
      ...(back ? [back] : []),
    ];
  const target = `window = "${at}"`;
  return [
    `hl.dsp.window.float({ ${target}, action = "enable" })`,
    ...PROPS.map(
      ([prop, value]) =>
        `hl.dsp.window.set_prop({ ${target}, prop = "${prop}", value = "${value}" })`,
    ),
    `hl.dsp.window.resize({ ${target}, x = ${width}, y = ${height}, relative = false })`,
    `hl.dsp.window.move({ ${target}, x = ${x}, y = ${y}, relative = false })`,
    ...(focus ? [`hl.dsp.focus({ ${target} })`] : []),
    ...(back ? [back] : []),
  ];
}

export function hyprlandWarp(cursor: unknown, lua: boolean): string | null {
  const { x, y } = (cursor ?? {}) as { x?: unknown; y?: unknown };
  if (!Number.isInteger(x) || !Number.isInteger(y)) return null;
  return lua ? `hl.dsp.cursor.move({ x = ${x}, y = ${y} })` : `movecursor ${x} ${y}`;
}

export function checkHyprctlBatch(output: string) {
  const replies = output.split(/\s+/).filter(Boolean);
  if (!replies.length || replies.some((reply) => reply !== "ok"))
    throw new Error(`hyprctl refused: ${output.trim().slice(0, 300)}`);
}

export function swayCommand(window: Found, placement: Placement): string {
  const { x, y, width, height } = whole(placement.rect);
  const commands = ["floating enable", "border none"];
  if (placement.kind === "overlay") commands.push("sticky enable");
  commands.push(`resize set ${width} px ${height} px`, `move absolute position ${x} px ${y} px`);
  if (placement.focus) commands.push("focus");
  return `[con_id=${window.id}] ${commands.join(", ")}`;
}

export function findHyprlandWindow(clients: unknown, pid: number, title: string): Found | null {
  if (!Array.isArray(clients)) return null;
  for (const client of clients) {
    if (client?.pid !== pid || client.title !== title || typeof client.address !== "string")
      continue;
    if (!/^0x[0-9a-f]+$/i.test(client.address)) continue;
    const frame = rect(client.at?.[0], client.at?.[1], client.size?.[0], client.size?.[1]);
    if (frame) return { id: client.address, frame };
  }
  return null;
}

function swayNode(tree: unknown, wanted: (node: SwayNode) => boolean): SwayNode | null {
  const stack: [SwayNode, number][] = [[tree as SwayNode, 0]];
  while (stack.length) {
    const [node, depth] = stack.pop()!;
    if (!node || typeof node !== "object" || depth > 64) continue;
    if (wanted(node)) return node;
    for (const child of [...(node.nodes ?? []), ...(node.floating_nodes ?? [])])
      stack.push([child, depth + 1]);
  }
  return null;
}

export function findSwayWindow(tree: unknown, pid: number, title: string): Found | null {
  const node = swayNode(tree, (node) => {
    if (node.pid !== pid || node.name !== title || !Number.isInteger(node.id) || !node.rect)
      return false;
    return rect(node.rect.x, node.rect.y, node.rect.width, node.rect.height) !== null;
  });
  const { x, y, width, height } = node?.rect ?? {};
  const frame = rect(x, y, width, height);
  return node && frame ? { id: String(node.id), frame } : null;
}

export function focusedWindow(desktop: LinuxDesktop, reply: unknown, pid: number): string | null {
  if (desktop === "hyprland") {
    const { address, pid: owner } = (reply ?? {}) as { address?: unknown; pid?: unknown };
    return typeof address === "string" && /^0x[0-9a-f]+$/i.test(address) && owner !== pid
      ? address
      : null;
  }
  const node = swayNode(reply, (node) => node.focused === true);
  return node && Number.isInteger(node.id) && node.pid && node.pid !== pid ? String(node.id) : null;
}

export function refocusCommand(desktop: LinuxDesktop, id: string, lua: boolean): string {
  if (desktop === "sway") return `[con_id=${id}] focus`;
  return lua ? `hl.dsp.focus({ window = "address:${id}" })` : `focuswindow address:${id}`;
}

export function createLinuxPlacer(desktop: LinuxDesktop, pid: number) {
  if (desktop !== "hyprland" && desktop !== "sway") return null;
  const signal = () => AbortSignal.timeout(1_000);
  let lua = Promise.resolve(false);
  let queue: Promise<unknown> = Promise.resolve();
  const inOrder = <T>(work: () => Promise<T>) => {
    const next = queue.then(work);
    queue = Promise.allSettled([next]);
    return next;
  };
  let focused: string | null = null;
  let ruled: Promise<unknown> | null = null;
  const query = async (what: string) => JSON.parse(await hyprctl(`j/${what}`, signal()));
  const dispatch = async (commands: string[]) =>
    checkHyprctlBatch(
      await hyprctl(
        `[[BATCH]]${commands.map((command) => `dispatch ${command}`).join(" ; ")}`,
        signal(),
      ),
    );
  const sway = (command: string) => swaymsg(SWAY_RUN, command, signal());
  const tree = () => swaymsg(SWAY_TREE, "", signal());
  async function find(title: string): Promise<Found | null> {
    return desktop === "hyprland"
      ? findHyprlandWindow(await query("clients"), pid, title)
      : findSwayWindow(await tree(), pid, title);
  }
  return {
    async prepare() {
      if (desktop === "sway") {
        ruled ??= sway(SWAY_RULE);
        return void (await ruled.catch(() => {
          ruled = null;
        }));
      }
      const previous = lua;
      lua = hyprctl(`/eval ${HYPRLAND_RULE}`, signal()).then(
        (reply) => reply.trim() === "ok",
        () => previous,
      );
      await lua;
    },
    async remember() {
      focused = null;
      focused = focusedWindow(
        desktop,
        desktop === "hyprland" ? await query("activewindow") : await tree(),
        pid,
      );
    },
    restore(): Promise<void> {
      const id = focused;
      focused = null;
      if (!id) return Promise.resolve();
      return inOrder(async () => {
        if (desktop === "sway") return void (await sway(refocusCommand(desktop, id, false)));
        await dispatch([refocusCommand(desktop, id, await lua)]);
      });
    },
    cursor(): Promise<unknown> {
      return desktop === "hyprland"
        ? bestEffort("point.cursor", query("cursorpos"))
        : Promise.resolve(null);
    },
    async layout(rect: Rect, display: Rect): Promise<Rect> {
      return desktop === "hyprland" ? toLayout(rect, display, await query("monitors")) : rect;
    },
    async pointer(displays: readonly { bounds: Rect }[]): Promise<Point | null> {
      if (desktop !== "hyprland") return null;
      const [at, monitors] = await Promise.all([query("cursorpos"), query("monitors")]);
      return fromLayout(at, displays, monitors);
    },
    place(title: string, placement: Placement, cursor: Promise<unknown>): Promise<boolean> {
      return inOrder(async () => {
        const window = await pollUntil(() => find(title), {
          intervalMs: 20,
          timeoutMs: 1_500,
          onTimeout: () => null,
        });
        if (!window) return false;
        let rect = placement.rect;
        if (desktop === "sway") await sway(swayCommand(window, placement));
        else {
          rect = toLayout(placement.rect, placement.display, await query("monitors"));
          await dispatch(hyprlandCommands(window, rect, placement.focus, await lua, await cursor));
        }
        const now = await find(title);
        const { x, y } = whole(rect);
        return (
          now !== null &&
          Math.abs(now.frame.x - x) <= PLACED_SLACK &&
          Math.abs(now.frame.y - y) <= PLACED_SLACK
        );
      });
    },
    warp(cursor: Promise<unknown>): Promise<void> {
      return inOrder(async () => {
        if (desktop === "sway") return void (await sway("seat - cursor move 0 0"));
        const command = hyprlandWarp(await cursor, await lua);
        if (command) await dispatch([command]);
      });
    },
  };
}

export type LinuxPlacer = NonNullable<ReturnType<typeof createLinuxPlacer>>;
