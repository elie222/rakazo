import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type {
  LiveConsent,
  RakazoDesktopPointAskPrefs,
  RakazoDesktopPointAskSettings,
} from "@rakazo/contracts";
import { isPointAccelerator } from "@rakazo/contracts";
import { readPrivateFile, writePrivateFile } from "../setup/setup-store.js";
import type { Point } from "./point-geometry.js";

const FILE_NAME = "point-ask.json";

export type PointAskPrefs = RakazoDesktopPointAskPrefs & {
  liveConsent?: string;
  handsFree?: boolean;
  panel?: Point;
  setup?: RakazoDesktopPointAskSettings["setup"];
};

export function defaultPointPrefs(platform: NodeJS.Platform): PointAskPrefs {
  return {
    shortcut: false,
    accelerator: platform === "darwin" ? "Alt+Space" : "Control+Alt+Space",
    tray: true,
  };
}

function isPoint(value: unknown): value is Point {
  if (!value || typeof value !== "object") return false;
  const { x, y } = value as Record<string, unknown>;
  return Number.isFinite(x) && Number.isFinite(y);
}

export function parsePointPrefs(raw: string | null, fallback: PointAskPrefs): PointAskPrefs {
  let value: unknown;
  try {
    value = raw ? JSON.parse(raw) : null;
  } catch {
    return fallback;
  }
  if (!value || typeof value !== "object") return fallback;
  const {
    shortcut,
    accelerator,
    tray,
    panel,
    setup,
    liveShortcut,
    liveConsent,
    handsFree,
    localSpeech,
  } = value as Record<string, unknown>;
  return {
    ...(typeof liveConsent === "string" && /^[a-f0-9]{64}$/.test(liveConsent)
      ? { liveConsent, ...(handsFree === true ? { handsFree: true } : {}) }
      : {}),
    ...(localSpeech === true ? { localSpeech } : {}),
    ...(liveShortcut === true ? { liveShortcut } : {}),
    shortcut: typeof shortcut === "boolean" ? shortcut : fallback.shortcut,
    accelerator: isPointAccelerator(accelerator) ? accelerator : fallback.accelerator,
    tray: typeof tray === "boolean" ? tray : fallback.tray,
    ...(setup === "dismissed" || setup === "intro" || setup === "permissions" || setup === "done"
      ? { setup }
      : {}),
    ...(isPoint(panel) ? { panel: { x: panel.x, y: panel.y } } : {}),
  };
}

export async function loadPointPrefs(dir: string, fallback: PointAskPrefs) {
  return parsePointPrefs(await readPrivateFile(path.join(dir, FILE_NAME), 4096), fallback);
}

export async function savePointPrefs(dir: string, prefs: PointAskPrefs) {
  await mkdir(dir, { recursive: true });
  await writePrivateFile(path.join(dir, FILE_NAME), `${JSON.stringify(prefs)}\n`);
}

export function pointShortcut(
  keys: {
    register(accelerator: string, run: () => void): boolean;
    unregister(accelerator: string): void;
    isRegistered(accelerator: string): boolean;
  },
  activate: () => void,
  compositor: () => boolean,
) {
  let held: string | null = null;
  let active = false;
  return {
    get active() {
      return active;
    },
    needsRebind(source: "setup" | "settings", current: PointAskPrefs, next: PointAskPrefs) {
      return (
        next.shortcut !== current.shortcut ||
        next.accelerator !== current.accelerator ||
        (source === "setup" && next.shortcut && !active)
      );
    },
    bind({ shortcut, accelerator }: PointAskPrefs): boolean {
      if (held) keys.unregister(held);
      const taken =
        shortcut && !keys.isRegistered(accelerator) && keys.register(accelerator, activate);
      held = taken ? accelerator : null;
      active = shortcut && (taken || compositor());
      return active || !shortcut;
    },
  };
}

export function launchCommand(env: NodeJS.ProcessEnv, execPath: string): string {
  const file = env.APPIMAGE || execPath;
  const quoted = /^[\w@%+=:,./-]+$/.test(file) ? file : `'${file.replaceAll("'", `'\\''`)}'`;
  return `${quoted} --point-ask`;
}

export function liveApproval(
  prefs: PointAskPrefs,
  origin: string,
  owner: string,
  consent?: LiveConsent,
) {
  if (!consent?.recipients.length) return { key: undefined, remembered: false };
  const recipients = consent.recipients.map(({ key, name }) => JSON.stringify([key, name])).sort();
  const key = createHash("sha256")
    .update(JSON.stringify([origin, owner, consent.scope, consent.version, recipients]))
    .digest("hex");
  return {
    key,
    remembered: prefs.liveConsent === key && consent.recipients.every((r) => r.allowed),
  };
}
