import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { DesktopPhoneAccessConfig, DesktopPhoneAccessState } from "@rakazo/contracts";
import { normalizeHttpsOrigin } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging";
import { desktop } from "../desktop-state.js";
import { t } from "../i18n.js";
import { handleIpc } from "../ipc/ipc.js";
import { readPrivateFile, writePrivateFile } from "../setup/setup-store.js";
import { isManagedComputerRequest } from "./computer-access.js";

const STACK_PHONE_ACCESS_FILE = ".desktop-phone-access.json";
const MAX_PHONE_ACCESS_BYTES = 1024;
const TAILSCALE_TIMEOUT_MS = 1_500;
const TAILSCALE_CANDIDATES = [
  "tailscale",
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
  "/usr/local/bin/tailscale",
  "/opt/homebrew/bin/tailscale",
  "/usr/bin/tailscale",
];

export const DEFAULT_PHONE_ACCESS: DesktopPhoneAccessConfig = { mode: "off" };

interface PhoneAccessStackEnv {
  webBind: "127.0.0.1" | "0.0.0.0";
  extraAuthOrigins: string[];
  allowedHosts: string[];
}

export function parsePhoneAccessConfig(value: unknown): DesktopPhoneAccessConfig | null {
  if (typeof value !== "object" || value === null) return null;
  const { mode, origin } = value as Record<string, unknown>;
  if (mode === "off") return { mode: "off" };
  if (mode === "lan") return { mode: "lan" };
  if (mode === "https" && typeof origin === "string") {
    const normalized = normalizeHttpsOrigin(origin);
    if (normalized) return { mode: "https", origin: normalized };
  }
  return null;
}

export async function readPhoneAccessConfig(stackDir: string): Promise<DesktopPhoneAccessConfig> {
  const raw = await readPrivateFile(
    path.join(stackDir, STACK_PHONE_ACCESS_FILE),
    MAX_PHONE_ACCESS_BYTES,
  );
  if (!raw) return DEFAULT_PHONE_ACCESS;
  try {
    return parsePhoneAccessConfig(JSON.parse(raw)) ?? DEFAULT_PHONE_ACCESS;
  } catch {
    return DEFAULT_PHONE_ACCESS;
  }
}

export async function writePhoneAccessConfig(
  stackDir: string,
  config: DesktopPhoneAccessConfig,
): Promise<DesktopPhoneAccessConfig> {
  const parsed = parsePhoneAccessConfig(config);
  if (!parsed) throw new Error("Invalid phone access configuration");
  await writePrivateFile(
    path.join(stackDir, STACK_PHONE_ACCESS_FILE),
    `${JSON.stringify(parsed)}\n`,
  );
  return parsed;
}

function isRfc1918Ipv4(address: string): boolean {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts as [number, number, number, number];
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

/**
 * Picks the host's private LAN IPv4 address (RFC1918), ignoring loopback, link-local,
 * and Tailscale CGNAT addresses (Tailscale should use HTTPS MagicDNS, not plain HTTP).
 */
export function detectLanIpv4(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): string | null {
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.internal) continue;
      if (entry.family !== "IPv4") continue;
      if (isRfc1918Ipv4(entry.address)) return entry.address;
    }
  }
  return null;
}

/**
 * Best-effort detection of a running Tailscale node's MagicDNS HTTPS origin.
 * Never required — any HTTPS reverse proxy or tunnel works with `mode: "https"`.
 */
export async function detectTailscaleHttpsOrigin(
  runCommand: (binary: string, args: string[]) => Promise<string | null> = runTailscaleStatus,
): Promise<string | null> {
  for (const candidate of TAILSCALE_CANDIDATES) {
    const stdout = await runCommand(candidate, ["status", "--json"]);
    if (!stdout) continue;
    try {
      const parsed = JSON.parse(stdout) as {
        BackendState?: unknown;
        Self?: { DNSName?: unknown };
      };
      if (parsed.BackendState !== "Running") return null;
      const dnsName = typeof parsed.Self?.DNSName === "string" ? parsed.Self.DNSName.trim() : "";
      const host = dnsName.replace(/\.+$/, "").toLowerCase();
      if (!host.endsWith(".ts.net")) return null;
      return normalizeHttpsOrigin(`https://${host}`);
    } catch {
      return null;
    }
  }
  return null;
}

function runTailscaleStatus(binary: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(binary, args, { timeout: TAILSCALE_TIMEOUT_MS, maxBuffer: 256 * 1024 }, (err, out) => {
      if (err || !out) resolve(null);
      else resolve(out);
    });
  });
}

function portOf(localWebUrl: string): number {
  const url = new URL(localWebUrl);
  if (url.port) return Number(url.port);
  return url.protocol === "https:" ? 443 : 80;
}

/**
 * Translates the explicit phone-access setting into stack bind & origin environment values.
 * Default (`off`) and `https` both keep the local web server strictly on `127.0.0.1`; only `lan`
 * binds the web proxy to `0.0.0.0`. API, Postgres, Docker, and host-computer services stay loopback.
 */
export function phoneAccessStackEnv(
  config: DesktopPhoneAccessConfig,
  localWebUrl: string,
  lanIp: string | null,
): PhoneAccessStackEnv {
  if (config.mode === "lan") {
    const port = portOf(localWebUrl);
    return {
      webBind: "0.0.0.0",
      extraAuthOrigins: lanIp ? [`http://${lanIp}:${port}`] : [],
      allowedHosts: [],
    };
  }
  if (config.mode === "https") {
    const host = new URL(config.origin).hostname;
    return {
      webBind: "127.0.0.1",
      extraAuthOrigins: [config.origin],
      allowedHosts: [host],
    };
  }
  return {
    webBind: "127.0.0.1",
    extraAuthOrigins: [],
    allowedHosts: [],
  };
}

export function buildPhoneAccessState(input: {
  config: DesktopPhoneAccessConfig;
  localWebUrl: string;
  lanIp: string | null;
  suggestedHttpsOrigin: string | null;
}): DesktopPhoneAccessState {
  const localPort = portOf(input.localWebUrl);
  const lanOrigin = input.lanIp ? `http://${input.lanIp}:${localPort}` : null;
  const httpsOrigin = input.config.mode === "https" ? input.config.origin : null;
  const reachableOrigin =
    input.config.mode === "lan" ? lanOrigin : input.config.mode === "https" ? httpsOrigin : null;
  return {
    mode: input.config.mode,
    reachableOrigin,
    lanOrigin,
    httpsOrigin,
    suggestedHttpsOrigin: input.suggestedHttpsOrigin,
    localPort,
  };
}

export function phoneAccessStackIdentity(
  config: DesktopPhoneAccessConfig,
  localWebUrl: string,
  lanIp: string | null,
): string {
  return createHash("sha256")
    .update(JSON.stringify(phoneAccessStackEnv(config, localWebUrl, lanIp)))
    .digest("hex");
}

export function mergeCommaList(existing: string | undefined, additions: readonly string[]): string {
  const values = [
    ...(existing ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
    ...additions,
  ];
  return [...new Set(values)].join(",");
}

export async function resolveNativePhoneAccessEnv(
  deps: { stackDir: string; detectLanIp?: () => string | null },
  localWebUrl: string,
  stackEnv: Map<string, string>,
): Promise<{ apiEnv: Record<string, string>; webEnv: Record<string, string> }> {
  const phoneNet = phoneAccessStackEnv(
    await readPhoneAccessConfig(deps.stackDir),
    localWebUrl,
    (deps.detectLanIp ?? detectLanIpv4)(),
  );
  const extraAuthOrigins = mergeCommaList(
    stackEnv.get("RAKAZO_EXTRA_AUTH_ORIGINS"),
    phoneNet.extraAuthOrigins,
  );
  const allowedHosts = mergeCommaList(stackEnv.get("RAKAZO_ALLOWED_HOSTS"), phoneNet.allowedHosts);
  return {
    apiEnv: extraAuthOrigins ? { RAKAZO_EXTRA_AUTH_ORIGINS: extraAuthOrigins } : {},
    webEnv: {
      WEB_HOST: phoneNet.webBind,
      ...(allowedHosts ? { RAKAZO_ALLOWED_HOSTS: allowedHosts } : {}),
    },
  };
}

export function registerPhoneAccessIpc(stackDir: string) {
  const readState = async () => {
    const [config, suggestedHttpsOrigin] = await Promise.all([
      readPhoneAccessConfig(stackDir),
      detectTailscaleHttpsOrigin(),
    ]);
    return buildPhoneAccessState({
      config,
      localWebUrl: desktop.localStack.webUrl(),
      lanIp: detectLanIpv4(),
      suggestedHttpsOrigin,
    });
  };
  handleIpc("desktop.phoneAccess.state", async (event) =>
    isManagedComputerRequest(event) ? readState() : null,
  );
  handleIpc("desktop.phoneAccess.update", async (event, rawConfig) => {
    if (!isManagedComputerRequest(event)) return null;
    const parsed = parsePhoneAccessConfig(rawConfig);
    if (!parsed) throw new Error(t("Invalid phone access settings."));
    const previous = await readPhoneAccessConfig(stackDir);
    await writePhoneAccessConfig(stackDir, parsed);
    const started = await desktop.localStack.start();
    if (started.phase !== "ready") {
      await bestEffort(
        "restore previous phone access config",
        writePhoneAccessConfig(stackDir, previous),
      );
      throw new Error(started.message ?? t("Could not restart the local server."));
    }
    return readState();
  });
}
