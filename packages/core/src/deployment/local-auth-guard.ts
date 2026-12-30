export type LocalAuthGuardResult = { enabled: true } | { enabled: false; reason: string };

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function isLoopbackHost(raw: string | undefined): boolean {
  if (!raw) return false;
  return LOOPBACK_HOSTS.has(raw.trim().toLowerCase());
}

function isLoopbackUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    return isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Decide whether the opt-in local-development `AUTH_DISABLED` toggle is safe to honor.
 * Always fails closed unless explicitly enabled, non-production, bound to loopback, and
 * configured with no non-loopback public URL.
 */
export function evaluateLocalAuthDisabled(
  env: Record<string, string | undefined> = process.env,
): LocalAuthGuardResult {
  const flag = env.AUTH_DISABLED?.trim().toLowerCase();
  if (flag !== "true" && flag !== "1") {
    return { enabled: false, reason: "AUTH_DISABLED is not enabled." };
  }
  if (env.NODE_ENV?.trim().toLowerCase() === "production") {
    return { enabled: false, reason: "AUTH_DISABLED is refused when NODE_ENV=production." };
  }
  const host = env.HOST?.trim();
  if (host && !isLoopbackHost(host)) {
    return {
      enabled: false,
      reason: `AUTH_DISABLED is refused for non-loopback HOST "${host}".`,
    };
  }
  const publicUrl = env.PUBLIC_APP_URL?.trim() || env.BETTER_AUTH_URL?.trim();
  if (publicUrl && !isLoopbackUrl(publicUrl)) {
    return {
      enabled: false,
      reason: `AUTH_DISABLED is refused for non-loopback public URL "${publicUrl}".`,
    };
  }
  return { enabled: true };
}
