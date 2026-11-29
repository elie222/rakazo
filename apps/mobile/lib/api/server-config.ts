import { isDevPlainHttpHost } from "@rakazo/contracts";

/** Shared by connection settings and reporting before the full API module can load. */
export const API_BASE_STORAGE_KEY = "rakazo.api_base";
export const LOCAL_API = "http://127.0.0.1:3100";
export const DEFAULT_API = process.env.EXPO_PUBLIC_API_URL ?? LOCAL_API;

/**
 * Whether a public hostname may be reached over plain HTTP in this development build. Expo inlines
 * only EXPO_PUBLIC_* variables, so the build carries its own tunnel-suffix list; without one,
 * contracts' helper reads the surrounding runtime environment.
 */
export function allowsDevPlainHttpHost(hostname: string): boolean {
  if (process.env.NODE_ENV !== "development") return false;
  const configured: string | undefined = process.env.EXPO_PUBLIC_RAKAZO_DEV_PLAIN_HTTP_HOSTS;
  if (configured === undefined) return isDevPlainHttpHost(hostname);
  const host = hostname.toLowerCase();
  const suffixes: string[] = configured
    .split(",")
    .map((entry: string) => entry.trim().toLowerCase())
    .filter((entry: string) => entry.startsWith("."));
  return suffixes.some((suffix: string) => host.endsWith(suffix));
}
