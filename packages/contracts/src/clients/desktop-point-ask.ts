import * as z from "zod";
import type { PointSourceInput } from "../threads/point-sources.js";

export const POINT_ASK_EVENT = "rakazo:point-ask";
export const POINT_ASK_PID = "rakazo_point";

const XKB: Record<string, string> = {
  Space: "space",
  Enter: "Return",
  PageUp: "Prior",
  PageDown: "Next",
  Backspace: "BackSpace",
};

export function pointAskChord(accelerator: string) {
  const parts = accelerator.split("+");
  const key = parts.pop() ?? "";
  const xkb = XKB[key] ?? (key.length === 1 ? key.toLowerCase() : key);
  const mods = parts.map((mod) =>
    mod === "Alt" || mod === "Option"
      ? "Alt"
      : mod === "Shift"
        ? "Shift"
        : mod === "Super" || mod === "Meta" || mod === "Command"
          ? "Super"
          : "Ctrl",
  );
  return { mods, key: xkb, sway: [...mods, xkb].join("+") };
}

export function pointAskFrameInset(platform: string): number {
  return platform === "darwin" ? 0 : 40;
}

export interface RakazoDesktopPointSource {
  key: string;
  source: Omit<PointSourceInput, "imageArtifactId">;
  icon?: string;
  crop?: string;
}

export interface RakazoDesktopPointBot {
  id: string;
  name: string;
  color: string;
}

export interface RakazoDesktopPointAskState {
  session: number;
  phase: "picking" | "composing" | "panel";
  sources: RakazoDesktopPointSource[];
  botId: string | null;
  typed?: string;
  startLive?: boolean;
  localSpeech?: boolean;
  liveDeviceId?: string;
  liveApp?: string;
  liveAlternate?: string;
}

export interface RakazoDesktopPointAskPrefs {
  liveShortcut?: boolean;
  localSpeech?: boolean;
  shortcut: boolean;
  accelerator: string;
  tray: boolean;
}

export interface RakazoDesktopPointAskSettings extends RakazoDesktopPointAskPrefs {
  setup?: "dismissed" | "intro" | "permissions" | "done";
  permissions?: { accessibility: boolean; screen: boolean };
  liveRemembered?: boolean;
  liveHandsFree?: boolean;
  registered: boolean;
  command?: string;
}

const MODIFIER = "(?:Command|Control|CommandOrControl|Alt|Option|Super|Meta)";
const KEY =
  "(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Space|Enter|Tab|Up|Down|Left|Right|Home|End|PageUp|PageDown|Insert|Delete|Backspace)";
const ACCELERATOR = new RegExp(
  `^(?=(?:[A-Za-z]+\\+)*${MODIFIER}\\+)(?:(?:${MODIFIER}|Shift)\\+){1,4}${KEY}$`,
);

export function isPointAccelerator(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 64 || !ACCELERATOR.test(value)) return false;
  const modifiers = value.split("+").slice(0, -1);
  return new Set(modifiers).size === modifiers.length;
}

export const LiveConsentSchema = z.object({
  // Older servers send only the hash; newer ones prefix it with a revision.
  scope: z
    .string()
    .max(128)
    .regex(/^(?:\d+\.)?[a-f0-9]{64}$/),
  version: z.string().min(1).max(64),
  recipients: z
    .array(
      z.object({
        key: z.string().regex(/^[a-f0-9]{64}$/),
        name: z.string().min(1).max(512),
        allowed: z.boolean(),
      }),
    )
    .max(8),
});
export type LiveConsent = z.infer<typeof LiveConsentSchema>;

export interface RakazoDesktopPointAsk {
  state: () => Promise<RakazoDesktopPointAskState | null>;
  onState: (listener: (state: RakazoDesktopPointAskState) => void) => () => void;
  setBots: (bots: RakazoDesktopPointBot[], current: string | null, owner: string) => Promise<void>;
  transcribe?: (language: string, pcm: Uint8Array) => Promise<string | null>;
  shareWindow?: (
    session: number,
    enabled: boolean,
    consent?: LiveConsent,
  ) => Promise<string | undefined>;
  highlight?: (session: number, label: string, window?: string) => Promise<void>;
  layout: (height: number) => Promise<void>;
  sent: (session: number) => Promise<void>;
  close: () => Promise<void>;
  openInApp: (botId: string) => Promise<void>;
}
