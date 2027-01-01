import { buildTrustedOrigins } from "@rakazo/auth";
import { SERVER_BUILD_HEADER } from "@rakazo/contracts";
import type { MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import type { AppEnv } from "../env.js";
import { isPublicPluginSubmissionPath } from "../integrations/plugin-submissions.js";

type OriginEnv = Pick<AppEnv, "webOrigin" | "apiUrl" | "authUrl"> & {
  extraAuthOrigins?: string[];
  nodeEnv?: string;
};

/**
 * Native clients always send the app scheme, including in Expo Go, so no
 * exp:// origin is trusted: it would accept any Expo host as a redirect target.
 * The loopback entries are the Expo web dev server, trusted only outside production.
 */
export function mobileAuthOrigins(nodeEnv: string | undefined) {
  if (nodeEnv === "production") return ["rakazo://"];
  return [
    "rakazo://",
    "http://localhost:8081",
    "http://127.0.0.1:8081",
    "http://localhost:19006",
    "http://127.0.0.1:19006",
  ];
}

export function isTrustedOrigin(origin: string, env: OriginEnv) {
  if (!origin) return true;
  if (origin.startsWith("rakazo://")) return true;
  return new Set(trustedRequestOrigins(env)).has(origin);
}

export function trustedRequestOrigins(env: OriginEnv) {
  return buildTrustedOrigins({
    origins: [env.webOrigin, env.apiUrl, env.authUrl, ...mobileAuthOrigins(env.nodeEnv)],
    // Exactly as configured, like Better Auth's extraOrigins: no loopback twins.
    extraOrigins: env.extraAuthOrigins,
    requestOrigins: true,
  });
}

export function createApiCors(env: OriginEnv): MiddlewareHandler {
  const middleware = cors({
    origin: (origin, c) => {
      if (isPublicPluginSubmissionPath(c.req.path)) return "*";
      if (!origin) return env.webOrigin;
      return isTrustedOrigin(origin, env) ? origin : "";
    },
    credentials: true,
    exposeHeaders: [SERVER_BUILD_HEADER, "x-voice-id"],
  });
  return (c, next) => (c.req.path.startsWith("/api/browser-sync/") ? next() : middleware(c, next));
}
