export type UserBrowserCdpLaunchArgs = {
  /** Dedicated profile directory (Chrome 136+ blocks remote debugging on the default profile). */
  profileDir: string;
  /** Loopback port for CDP (1024..65535). */
  port: number;
};

export type UserBrowserTaskMode = "cdp" | "screen_control";

const DEFAULT_PROFILE_SEGMENTS = [
  "/google/chrome/default",
  "/google/chrome",
  "/application support/google/chrome",
  "/.config/google-chrome",
];

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1024 && port <= 65_535;
}

/**
 * Build loopback-only Chrome launch arguments for a dedicated profile debugging session.
 * Returns `null` when the port is out of range or `profileDir` is blank or points at a standard
 * default Chrome profile directory (which Chrome 136+ refuses to expose over CDP).
 */
export function buildUserBrowserCdpArgs(input: UserBrowserCdpLaunchArgs): string[] | null {
  const profileDir = input.profileDir.trim();
  if (!profileDir || !isValidPort(input.port)) return null;
  const normalized = profileDir.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  if (DEFAULT_PROFILE_SEGMENTS.some((segment) => normalized.endsWith(segment))) {
    return null;
  }
  return [
    `--user-data-dir=${profileDir}`,
    "--remote-debugging-address=127.0.0.1",
    `--remote-debugging-port=${input.port}`,
    "--no-first-run",
    "--no-default-browser-check",
  ];
}

/** Prefer page-level CDP for web tasks when available, keeping screen control as fallback. */
export function selectUserBrowserControlMode(input: {
  isWebTask: boolean;
  cdpAvailable: boolean;
}): UserBrowserTaskMode {
  return input.isWebTask && input.cdpAvailable ? "cdp" : "screen_control";
}
