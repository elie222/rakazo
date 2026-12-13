import { readFileSync } from "node:fs";
import type { MinimumClientBuilds } from "@rakazo/contracts";
import {
  AnalyticsAppVersion,
  CLIENT_BUILD_HEADER,
  CLIENT_SURFACE_HEADER,
  CLIENT_SURFACES,
  CLIENT_UPDATE_REQUIRED,
  CLIENT_UPDATE_REQUIRED_STATUS,
  clientUpdateRequired,
  IPAD_HEADER,
  isBuildId,
  MOBILE_APP_HEADER,
  parseClientBuild,
  SERVER_BUILD_HEADER,
} from "@rakazo/contracts";
import { enrichLogContext } from "@rakazo/logging";
import type { MiddlewareHandler } from "hono";

/**
 * The web build ships in the same image as the API, so reading its id from its assets keeps one
 * source of truth. Dev servers and images without a web build have none; the handshake stays quiet.
 */
export function readDeployedWebBuild(
  file: URL = new URL("../../web/dist/build-id", import.meta.url),
): string | undefined {
  try {
    const build = readFileSync(file, "utf8").trim();
    return isBuildId(build) ? build : undefined;
  } catch {
    return undefined;
  }
}

/** Names the deployed web build on every reply and refuses clients older than their minimum. */
export function clientBuildMiddleware(options: {
  webBuild: string | undefined;
  minimums: MinimumClientBuilds;
}): MiddlewareHandler {
  return async (c, next) => {
    if (clientUpdateRequired(c.req.header(CLIENT_BUILD_HEADER), options.minimums)) {
      // The oRPC error shape, so web and mobile clients read it like any other RPC failure.
      return c.json(
        {
          json: {
            defined: false,
            code: CLIENT_UPDATE_REQUIRED,
            status: CLIENT_UPDATE_REQUIRED_STATUS,
            message: "Update required",
          },
        },
        CLIENT_UPDATE_REQUIRED_STATUS,
        {
          "cache-control": "no-store",
          ...(options.webBuild ? { [SERVER_BUILD_HEADER]: options.webBuild } : {}),
        },
      );
    }
    await next();
    if (options.webBuild) c.header(SERVER_BUILD_HEADER, options.webBuild);
  };
}

function browserOS(ua: string) {
  if (/Android/i.test(ua)) return "android";
  if (/iPhone|iPad|iPod|Macintosh.*Mobile\//i.test(ua)) return "ios";
  if (/Windows NT/i.test(ua)) return "windows";
  if (/Macintosh/i.test(ua)) return "macos";
  if (/CrOS/i.test(ua)) return "chromeos";
  if (/Linux/i.test(ua)) return "linux";
  return undefined;
}

/** Only coarse, validated client fields belong in ordinary logs and product events. */
export function clientSurfaceLogging(): MiddlewareHandler {
  return async (c, next) => {
    const ua = c.req.header("user-agent") ?? "";
    const mobile = /^(ios|android)(?:\/(.{1,40}))?$/.exec(c.req.header(MOBILE_APP_HEADER) ?? "");
    const desktop = ua.includes("Electron/")
      ? /\bRakazo\/(\S{1,40})(?:\s|$)/i.exec(ua)?.[1]
      : undefined;
    const build = parseClientBuild(c.req.header(CLIENT_BUILD_HEADER));
    const os = mobile?.[1] ?? (c.req.header(IPAD_HEADER) === "1" ? "ios" : browserOS(ua));
    const version =
      mobile?.[2] ??
      desktop ??
      (!mobile && !ua.includes("Electron/") && build?.kind === "web" ? build.build : undefined);
    if (os) enrichLogContext({ "client.os": os });
    if (version && AnalyticsAppVersion.safeParse(version).success)
      enrichLogContext({ "client.app_version": version });
    if (build) enrichLogContext({ "client.build": build.build });
    const surface = c.req.header(CLIENT_SURFACE_HEADER);
    if ((CLIENT_SURFACES as readonly string[]).includes(surface ?? "")) {
      enrichLogContext({ "client.surface": surface });
    }
    await next();
  };
}
