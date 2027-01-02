import { randomBytes } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ScreenRequest, ScreenSession } from "@rakazo/adapter-kit";
import { desktopUrl } from "@rakazo/core/node/desktop-runtime";

/**
 * Opt-in live view of a host X11 display (RAKAZO_DESKTOP_SCREEN_DISPLAY), served through an
 * operator-managed loopback x11vnc + websockify/noVNC stack using a TokenFile directory
 * (RAKAZO_DESKTOP_SCREEN_TARGETS). The API seals the returned loopback URL into the authenticated
 * /novnc screen proxy, so nothing here is reachable without a Rakazo session.
 *
 * Optional port overrides:
 * - RAKAZO_DESKTOP_SCREEN_WEB_PORT (default 6081, websockify/noVNC HTTP port)
 * - RAKAZO_DESKTOP_SCREEN_VIEW_PORT (default 5931, view-only x11vnc RFB port)
 * - RAKAZO_DESKTOP_SCREEN_CONTROL_PORT (default 5932, interactive x11vnc RFB port)
 */
export const DESKTOP_SCREEN_TARGETS_ENV = "RAKAZO_DESKTOP_SCREEN_TARGETS";

export interface DesktopScreenStream {
  targets: string;
  webPort: number;
  viewPort: number;
  controlPort: number;
}

// One view token per API process; TokenFile reloads the directory on every handshake.
const viewToken = randomBytes(18).toString("base64url");

function port(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 && parsed < 65536 ? parsed : fallback;
}

export function desktopScreenStream(
  env: NodeJS.ProcessEnv = process.env,
): DesktopScreenStream | undefined {
  const targets = env[DESKTOP_SCREEN_TARGETS_ENV]?.trim();
  if (!targets) return undefined;
  return {
    targets,
    webPort: port(env.RAKAZO_DESKTOP_SCREEN_WEB_PORT, 6081),
    viewPort: port(env.RAKAZO_DESKTOP_SCREEN_VIEW_PORT, 5931),
    controlPort: port(env.RAKAZO_DESKTOP_SCREEN_CONTROL_PORT, 5932),
  };
}

async function publishTarget(stream: DesktopScreenStream, name: "view" | "control", line: string) {
  await mkdir(stream.targets, { recursive: true, mode: 0o700 });
  const target = path.join(stream.targets, name);
  const next = `${target}.next`;
  await writeFile(next, line ? `${line}\n` : "", { mode: 0o600 });
  await rename(next, target);
}

export async function connectDesktopScreenStream(
  stream: DesktopScreenStream,
  request: ScreenRequest,
): Promise<ScreenSession> {
  const control = request.interactive === true && Boolean(request.controlToken);
  // A control token replaces the previous one, so an older lease cannot open new control streams.
  const token = control && request.controlToken ? request.controlToken : viewToken;
  const vncPort = control ? stream.controlPort : stream.viewPort;
  await publishTarget(stream, control ? "control" : "view", `${token}: 127.0.0.1:${vncPort}`);
  return {
    url: desktopUrl(`http://127.0.0.1:${stream.webPort}/embed.html`, token),
    mimeType: "text/html",
    close: async () => undefined,
  };
}

/** Releasing control revokes the control token; the screen proxy already closes open control sockets. */
export async function setDesktopScreenStreamControl(
  stream: DesktopScreenStream,
  interactive: boolean,
  controlToken?: string,
): Promise<void> {
  if (interactive && controlToken) {
    await publishTarget(stream, "control", `${controlToken}: 127.0.0.1:${stream.controlPort}`);
  } else if (!interactive) {
    await publishTarget(stream, "control", "");
  }
}
