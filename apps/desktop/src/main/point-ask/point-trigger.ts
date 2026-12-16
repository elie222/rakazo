import net from "node:net";
import path from "node:path";
import { POINT_ASK_EVENT, POINT_ASK_PID, pointAskChord } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging";
import type { LinuxDesktop } from "./linux.js";
import { SWAY_RUN as RUN_COMMAND, swayMessage, swayReader } from "./linux.js";

const SUBSCRIBE = 2;
const WORKSPACE_EVENT = 0x80000000;
const BINDING_EVENT = 0x80000005;
const MAX_MESSAGE = 1024 * 1024;
const RETRY_MS = 2_000;

export function lineReader(onLine: (line: string) => void) {
  let rest = "";
  return (chunk: string): boolean => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) onLine(line);
    return rest.length <= MAX_MESSAGE;
  };
}

type SwayEvent = { change?: unknown; binding?: { command?: unknown } | null };

function swayEvent(payload: string): SwayEvent {
  try {
    const value: unknown = JSON.parse(payload);
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

export function startPointTrigger(deps: {
  desktop: LinuxDesktop;
  env: NodeJS.ProcessEnv;
  pid: number;
  command: string;
  accelerator: () => string | null;
  activate: () => void;
  hyprctl: (request: string) => Promise<unknown>;
}) {
  const nop = `nop ${POINT_ASK_EVENT}`;
  let socket: net.Socket | null = null;
  let retry: NodeJS.Timeout | undefined;
  let stopped = false;
  let bound: string | null = null;

  function listen(file: string, opened: (socket: net.Socket) => (chunk: Buffer) => boolean) {
    const next = net.createConnection(file);
    socket = next;
    let read: ((chunk: Buffer) => boolean) | null = null;
    next.on("connect", () => {
      read = opened(next);
    });
    next.on("data", (chunk: Buffer) => {
      if (read && !read(chunk)) next.destroy();
    });
    next.on("error", () => next.destroy());
    next.on("close", () => {
      if (socket !== next) return;
      socket = null;
      if (!stopped) retry = setTimeout(() => listen(file, opened), RETRY_MS);
    });
  }

  function press() {
    if (!stopped && deps.accelerator()) deps.activate();
  }

  function announce(pid: number | "nil" = deps.pid) {
    void bestEffort("point.trigger.announce", deps.hyprctl(`/eval ${POINT_ASK_PID} = ${pid}`));
  }

  function swayBind(target: net.Socket) {
    const chord = deps.accelerator();
    const next = chord && pointAskChord(chord).sway;
    if (bound && bound !== next)
      target.write(swayMessage(RUN_COMMAND, `unbindsym --no-warn ${bound}`));
    bound = next || null;
    if (bound) target.write(swayMessage(RUN_COMMAND, `bindsym --no-warn ${bound} ${nop}`));
  }

  const runtime = deps.env.XDG_RUNTIME_DIR;
  const signature = deps.env.HYPRLAND_INSTANCE_SIGNATURE;
  if (deps.desktop === "hyprland" && runtime && signature)
    listen(path.join(runtime, "hypr", signature, ".socket2.sock"), () => {
      announce();
      const read = lineReader((line) => {
        if (line === `custom>>${POINT_ASK_EVENT}`) {
          press();
        } else if (line.startsWith("configreloaded>>") && !stopped) announce();
      });
      return (chunk) => read(chunk.toString("utf8"));
    });
  else if (deps.desktop === "sway" && deps.env.SWAYSOCK)
    listen(deps.env.SWAYSOCK, (target) => {
      target.write(swayMessage(SUBSCRIBE, JSON.stringify(["binding", "workspace"])));
      swayBind(target);
      return swayReader((type, payload) => {
        const event = swayEvent(payload);
        if (stopped) return;
        if (type === BINDING_EVENT && event.binding?.command === nop) press();
        else if (type === WORKSPACE_EVENT && event.change === "reload") swayBind(target);
      });
    });
  else return null;

  return {
    rebind() {
      if (socket && deps.desktop === "sway" && !socket.connecting) swayBind(socket);
    },
    stop() {
      stopped = true;
      clearTimeout(retry);
      const open = socket;
      socket = null;
      if (open && bound)
        open.write(swayMessage(RUN_COMMAND, `bindsym --no-warn ${bound} exec ${deps.command}`));
      open?.end();
      if (deps.desktop === "hyprland") announce("nil");
    },
  };
}
