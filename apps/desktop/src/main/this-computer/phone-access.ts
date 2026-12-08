import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { DesktopPhoneAccessConfig, DesktopPhoneAccessState } from "@rakazo/contracts";
import { normalizeHttpsOrigin } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging";
import { desktop } from "../desktop-state.js";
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

const VIRTUAL_INTERFACE =
  /^(?:docker|br-|veth|virbr|vboxnet|vmnet|utun|tun|tap|wg|tailscale|bridge|awdl|llw|anpi|lo)/i;
const PREFERRED_LAN_INTERFACE = /^(?:en\d|eth\d|wlan\d|wl[a-z0-9]|wi-fi|ethernet)/i;

/**
 * Picks the host's private LAN IPv4 address (RFC1918), skipping loopback, link-local,
 * Tailscale CGNAT, and virtual/container bridges (Docker, VMware, utun, etc.), and preferring
 * primary Wi-Fi/Ethernet interfaces.
 */
export function detectLanIpv4(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): string | null {
  let fallback: string | null = null;
  for (const [name, entries] of Object.entries(interfaces)) {
    if (!entries || VIRTUAL_INTERFACE.test(name)) continue;
    for (const entry of entries) {
      if (entry.internal) continue;
      if (entry.family !== "IPv4") continue;
      if (!isRfc1918Ipv4(entry.address)) continue;
      if (PREFERRED_LAN_INTERFACE.test(name)) return entry.address;
      fallback ??= entry.address;
    }
  }
  return fallback;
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
  if (config.mode === "lan" && lanIp) {
    const port = portOf(localWebUrl);
    return {
      webBind: "0.0.0.0",
      extraAuthOrigins: [`http://${lanIp}:${port}`],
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
  _localWebUrl: string,
  lanIp: string | null,
): string {
  // Hash bind capability (boundLan) rather than the transient DHCP IP so a Wi-Fi lease change
  // never invalidates a healthy running stack, while starting without a LAN IP (127.0.0.1) vs
  // with one (0.0.0.0) stays distinct.
  return createHash("sha256")
    .update(
      JSON.stringify({
        mode: config.mode,
        origin: config.mode === "https" ? config.origin : null,
        boundLan: config.mode === "lan" && lanIp !== null,
      }),
    )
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
  let pendingUpdate: Promise<unknown> = Promise.resolve();
  const readState = async () => {
    const [config, suggestedHttpsOrigin] = await Promise.all([
      readPhoneAccessConfig(stackDir),
      detectTailscaleHttpsOrigin(),
    ]);
    const lanIp = detectLanIpv4();
    const state = buildPhoneAccessState({
      config,
      localWebUrl: desktop.localStack.webUrl(),
      lanIp,
      suggestedHttpsOrigin,
    });
    // If LAN mode started before a Wi-Fi/Ethernet IP existed, the listener is still loopback-only.
    if (
      config.mode === "lan" &&
      state.lanOrigin &&
      !(await desktop.localStack.matchesDesiredStack())
    ) {
      return { ...state, reachableOrigin: null };
    }
    return state;
  };
  const applyStart = async () => {
    let started = await desktop.localStack.start();
    // If start() joined an earlier attempt that read the previous config, start once more.
    if (started.phase === "ready" && !(await desktop.localStack.matchesDesiredStack())) {
      started = await desktop.localStack.start();
    }
    return started;
  };
  handleIpc("desktop.phoneAccess.state", async (event) =>
    isManagedComputerRequest(event) ? readState() : null,
  );
  handleIpc("desktop.phoneAccess.update", (event, rawConfig) => {
    if (!isManagedComputerRequest(event)) return Promise.resolve(null);
    const runUpdate = async () => {
      const parsed = parsePhoneAccessConfig(rawConfig);
      if (!parsed) throw new Error("Invalid phone access settings.");
      const previous = await readPhoneAccessConfig(stackDir);
      await writePhoneAccessConfig(stackDir, parsed);
      const started = await applyStart();
      if (started.phase !== "ready") {
        await bestEffort(
          "restore previous phone access config",
          writePhoneAccessConfig(stackDir, previous).then(() => applyStart()),
        );
        throw new Error(started.message ?? "Could not restart the local server.");
      }
      return readState();
    };
    const run = pendingUpdate.then(runUpdate, runUpdate);
    pendingUpdate = run;
    return run;
  });
}
