import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type {
  ComputerAction,
  ComputerActionRequest,
  ComputerObservation,
} from "@rakazo/adapter-kit";
import { computerObservation } from "../../../computers/screens/computer-support.js";

/**
 * Opt-in Linux X11 screen support for the desktop provider.
 * When set (for example ":0"), the desktop provider sees and drives that X11 display on this host:
 * scrot for screenshots, sharp to downscale, xdotool for input. Unset keeps the headless placeholder.
 */
export const DESKTOP_SCREEN_DISPLAY_ENV = "RAKAZO_DESKTOP_SCREEN_DISPLAY";
/** The width the model sees; a wider screen is scaled down to it and coordinates are scaled back up. */
const OBSERVED_WIDTH = 1280;
const COMMAND_TIMEOUT_MS = 15_000;

export interface DesktopX11Runner {
  run(display: string, file: string, args: string[]): Promise<string>;
  detached(display: string, file: string, args: string[]): Promise<void>;
}

export function desktopScreenDisplay(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env[DESKTOP_SCREEN_DISPLAY_ENV]?.trim();
  return value ? value : undefined;
}

function defaultRun(display: string, file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        env: { ...process.env, DISPLAY: display },
        timeout: COMMAND_TIMEOUT_MS,
        maxBuffer: 1 << 20,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            new Error(
              `${file} ${args.slice(0, 2).join(" ")} failed: ${(stderr || error.message).trim().slice(0, 300)}`,
            ),
          );
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

function defaultDetached(display: string, file: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, DISPLAY: display },
    });
    child.once("error", (error) => reject(new Error(`could not start ${file}: ${error.message}`)));
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

const DEFAULT_RUNNER: DesktopX11Runner = {
  run: defaultRun,
  detached: defaultDetached,
};

async function geometry(
  display: string,
  runner: DesktopX11Runner,
): Promise<{ width: number; height: number }> {
  const [width, height] = (await runner.run(display, "xdotool", ["getdisplaygeometry"]))
    .trim()
    .split(/\s+/)
    .map(Number);
  if (!width || !height) throw new Error(`could not read the size of display ${display}`);
  return { width, height };
}

function observedSize(real: { width: number; height: number }) {
  if (real.width <= OBSERVED_WIDTH) return { ...real };
  return {
    width: OBSERVED_WIDTH,
    height: Math.max(1, Math.round((real.height * OBSERVED_WIDTH) / real.width)),
  };
}

export async function observeDesktopScreen(
  display: string,
  runner: DesktopX11Runner = DEFAULT_RUNNER,
): Promise<ComputerObservation> {
  const dir = await mkdtemp(path.join(tmpdir(), "rakazo-screen-"));
  try {
    const file = path.join(dir, "screen.png");
    await runner
      .run(display, "scrot", ["-p", "-o", file])
      .catch(() => runner.run(display, "scrot", ["-o", file]));
    const raw = await readFile(file);
    const { default: sharp } = await import("sharp");
    const meta = await sharp(raw).metadata();
    const real = { width: meta.width ?? 0, height: meta.height ?? 0 };
    if (!real.width || !real.height) {
      throw new Error(`screenshot of display ${display} was empty`);
    }
    const seen = observedSize(real);
    const image =
      seen.width === real.width && seen.height === real.height
        ? raw
        : await sharp(raw).resize(seen.width, seen.height, { fit: "fill" }).png().toBuffer();
    let cursor: { x: number; y: number } | undefined;
    try {
      const located = await runner.run(display, "xdotool", ["getmouselocation", "--shell"]);
      const x = Number(/X=(-?\d+)/.exec(located)?.[1]);
      const y = Number(/Y=(-?\d+)/.exec(located)?.[1]);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        cursor = {
          x: Math.round((x * seen.width) / real.width),
          y: Math.round((y * seen.height) / real.height),
        };
      }
    } catch {
      // The cursor is optional in an observation.
    }
    let activeWindow: { id: string; title?: string } | undefined;
    try {
      const id = (await runner.run(display, "xdotool", ["getactivewindow"])).trim();
      if (id) {
        const title = (
          await runner.run(display, "xdotool", ["getwindowname", id]).catch(() => "")
        ).trim();
        activeWindow = { id, ...(title ? { title: title.slice(0, 200) } : {}) };
      }
    } catch {
      // No focused window (for example only the desktop) is a normal state.
    }
    return computerObservation(new Uint8Array(image), {
      mimeType: "image/png",
      width: seen.width,
      height: seen.height,
      ...(cursor ? { cursor } : {}),
      ...(activeWindow ? { activeWindow } : {}),
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const KEY_NAMES: Record<string, string> = {
  enter: "Return",
  return: "Return",
  esc: "Escape",
  escape: "Escape",
  tab: "Tab",
  backspace: "BackSpace",
  delete: "Delete",
  del: "Delete",
  space: "space",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  pageup: "Prior",
  pagedown: "Next",
  home: "Home",
  end: "End",
  insert: "Insert",
  ctrl: "ctrl",
  control: "ctrl",
  alt: "alt",
  option: "alt",
  shift: "shift",
  cmd: "super",
  command: "super",
  meta: "super",
  super: "super",
  win: "super",
  windows: "super",
};

function keyName(key: string): string {
  const trimmed = key.trim();
  const lowered = trimmed.toLowerCase();
  return Object.hasOwn(KEY_NAMES, lowered) ? KEY_NAMES[lowered]! : trimmed;
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/**
 * The bot's own Chrome uses a separate profile and WM_CLASS so focusing or launching "chrome"
 * stays isolated from the user's own Chrome windows.
 */
const BOT_CHROME_CLASS = "rakazo-chrome";

function isChromeName(application: string): boolean {
  return ["chrome", "google chrome", "google-chrome", "browser", BOT_CHROME_CLASS].includes(
    application.trim().toLowerCase(),
  );
}

function launchCommand(application: string, uri?: string): { file: string; args: string[] } {
  const name = application.trim().toLowerCase();
  if (isChromeName(name)) {
    return {
      file: "google-chrome",
      args: [
        `--class=${BOT_CHROME_CLASS}`,
        `--user-data-dir=${path.join(homedir(), ".config", "rakazo-chrome")}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--password-store=basic",
        "--new-window",
        ...(uri ? [uri] : []),
      ],
    };
  }
  const file =
    name === "files" || name === "file manager"
      ? "thunar"
      : name === "terminal"
        ? "xfce4-terminal"
        : application.trim();
  return { file, args: uri ? [uri] : [] };
}

async function findWindow(
  display: string,
  application: string,
  runner: DesktopX11Runner,
): Promise<string | undefined> {
  const chrome = isChromeName(application);
  const target = chrome ? BOT_CHROME_CLASS : application;
  for (const mode of chrome ? ["--class", "--classname"] : ["--class", "--name"]) {
    const out = await runner
      .run(display, "xdotool", ["search", "--onlyvisible", mode, target])
      .catch(() => "");
    const id = out.trim().split(/\s+/).filter(Boolean).pop();
    if (id) return id;
  }
  return undefined;
}

export async function actOnDesktopScreen(
  display: string,
  actions: readonly ComputerAction[],
  home: string,
  runner: DesktopX11Runner = DEFAULT_RUNNER,
): Promise<number> {
  const real = await geometry(display, runner);
  const seen = observedSize(real);
  const toReal = (x: number, y: number) => ({
    x: Math.min(real.width - 1, Math.max(0, Math.round((x * real.width) / seen.width))),
    y: Math.min(real.height - 1, Math.max(0, Math.round((y * real.height) / seen.height))),
  });
  let completed = 0;
  for (const action of actions) {
    if (action.kind === "pointer") {
      const at = toReal(action.x, action.y);
      const button = action.button === "right" ? "3" : "1";
      const move = ["mousemove", String(at.x), String(at.y)];
      if (action.type === "move") await runner.run(display, "xdotool", move);
      else if (action.type === "down")
        await runner.run(display, "xdotool", [...move, "mousedown", button]);
      else if (action.type === "up")
        await runner.run(display, "xdotool", [...move, "mouseup", button]);
      else await runner.run(display, "xdotool", [...move, "click", button]);
    } else if (action.kind === "key") {
      const combo = [...(action.modifiers ?? []).map(keyName), keyName(action.key)].join("+");
      await runner.run(display, "xdotool", ["key", combo]);
    } else if (action.kind === "clipboard") {
      await runner.run(display, "xdotool", ["type", "--delay", "12", "--", action.text]);
    } else if (action.kind === "scroll") {
      if (action.x !== undefined && action.y !== undefined) {
        const at = toReal(action.x, action.y);
        await runner.run(display, "xdotool", ["mousemove", String(at.x), String(at.y)]);
      }
      const button = { up: "4", down: "5", left: "6", right: "7" }[action.direction];
      await runner.run(display, "xdotool", [
        "click",
        "--repeat",
        String(Math.max(1, action.amount ?? 3)),
        "--delay",
        "30",
        button,
      ]);
    } else if (action.kind === "wait") {
      await sleep(Math.min(5000, Math.max(0, action.ms)));
    } else if (action.kind === "open") {
      const resolvedHome = path.resolve(home);
      const target = /^[a-z][a-z0-9+.-]*:\/\//i.test(action.path)
        ? action.path
        : path.resolve(resolvedHome, action.path);
      if (
        !/^[a-z][a-z0-9+.-]*:\/\//i.test(target) &&
        target !== resolvedHome &&
        !target.startsWith(resolvedHome + path.sep)
      ) {
        throw new Error("open_path is limited to this computer's workspace or a URL");
      }
      await runner.detached(display, "xdg-open", [target]);
    } else if (action.kind === "launch" || action.kind === "focus") {
      const found =
        action.kind === "focus" ? await findWindow(display, action.application, runner) : undefined;
      if (found) {
        await runner.run(display, "xdotool", ["windowactivate", found]);
        await sleep(150);
      } else {
        const launch = launchCommand(action.application, action.uri);
        await runner.detached(display, launch.file, launch.args);
      }
    }
    completed += 1;
  }
  return completed;
}

export async function actAndObserveDesktopScreen(
  display: string,
  request: ComputerActionRequest,
  actions: readonly ComputerAction[],
  home: string,
  runner: DesktopX11Runner = DEFAULT_RUNNER,
) {
  const completed = await actOnDesktopScreen(display, actions, home, runner);
  if (request.observe === false) return { completed };
  await sleep(Math.min(5000, Math.max(0, request.settleMs ?? 300)));
  return { completed, observation: await observeDesktopScreen(display, runner) };
}
