import { randomUUID } from "node:crypto";
import type { SandboxProvider } from "@rakazo/adapter-kit";
import {
  authenticateBrowserSyncToken,
  clearRunningSpaceBrowsers,
  disconnectBrowserSync,
  EncryptedSecretStore,
  markBrowserSyncPaired,
  readBrowserSyncStatus,
  removeBrowserSyncSite,
  updateBrowserSyncConnection,
  upsertBrowserSyncSites,
} from "@rakazo/adapters";
import { BrowserSyncConfigPatchSchema, BrowserSyncUploadSchema } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { Context, Hono } from "hono";
import { cors } from "hono/cors";
import { requestClientIp } from "../http/client-ip.js";
import { requestBodyLimit } from "../http/request-body-limit.js";

const MAX_BROWSER_SYNC_BODY_BYTES = 4 * 1024 * 1024;
const EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_WRITES = 60;
const RATE_LIMIT_MAX_AUTH_ATTEMPTS = 120;
const RATE_LIMIT_MAX_AUTH_FAILURES = 20;

function bearerToken(c: Context): string | null {
  const header = c.req.header("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

function clientErrorStatus(code: ClientError["code"]): 400 | 401 | 403 | 404 | 409 | 429 | 503 {
  switch (code) {
    case "UNAUTHORIZED":
      return 401;
    case "FORBIDDEN":
      return 403;
    case "NOT_FOUND":
      return 404;
    case "CONFLICT":
      return 409;
    case "TOO_MANY_REQUESTS":
      return 429;
    case "SERVICE_UNAVAILABLE":
      return 503;
    default:
      return 400;
  }
}

/** Shared Postgres fixed-window counter across API replicas using the existing rateLimit table. */
async function allowSharedRate(
  prisma: PrismaClient,
  key: string,
  maxRequests: number,
  windowMs: number,
): Promise<boolean> {
  const now = BigInt(Date.now());
  const windowBig = BigInt(windowMs);
  const id = randomUUID();
  return runAsSystem("browser sync shared rate limit", async () => {
    const [row] = await prisma.$queryRaw<Array<{ count: number }>>`
      INSERT INTO "rateLimit" ("id", "key", "count", "lastRequest")
      VALUES (${id}, ${key}, 1, ${now})
      ON CONFLICT ("key") DO UPDATE SET
        "count" = CASE
          WHEN (${now} - "rateLimit"."lastRequest") >= ${windowBig} THEN 1
          ELSE "rateLimit"."count" + 1
        END,
        "lastRequest" = CASE
          WHEN (${now} - "rateLimit"."lastRequest") >= ${windowBig} THEN ${now}
          ELSE "rateLimit"."lastRequest"
        END
      RETURNING "count"
    `;
    return (row?.count ?? 0) <= maxRequests;
  });
}

export function mountBrowserSync(
  app: Hono,
  deps: {
    enabled: boolean;
    prisma: PrismaClient;
    encryptionKey: string;
    events: Pick<ThreadEvents, "publishSpaceChange">;
    sandbox?: Pick<SandboxProvider, "pageBrowser">;
  },
): void {
  if (!deps.enabled) {
    app.all("/api/browser-sync/*", (c) =>
      c.json({ error: "Browser sync is disabled on this server." }, 403),
    );
    return;
  }

  const cipher = new EncryptedSecretStore(deps.encryptionKey);

  // Bearer-authenticated route: never allow cookie credentials on extension CORS.
  app.use(
    "/api/browser-sync/*",
    cors({
      origin: (origin) => (origin && EXTENSION_ORIGIN.test(origin) ? origin : ""),
      allowHeaders: ["Authorization", "Content-Type"],
      allowMethods: ["GET", "PUT", "PATCH", "POST", "DELETE", "OPTIONS"],
      credentials: false,
    }),
  );
  app.use("/api/browser-sync/*", requestBodyLimit(MAX_BROWSER_SYNC_BODY_BYTES));

  const publish = (spaceId: string) =>
    deps.events.publishSpaceChange
      ? bestEffort(
          "publish browser sync change",
          deps.events.publishSpaceChange(spaceId, "browserSync"),
        )
      : Promise.resolve();

  async function requireAuth(c: Context) {
    const ip = requestClientIp(c) ?? "unknown";
    if (
      !(await allowSharedRate(
        deps.prisma,
        `bsync:auth:${ip}`,
        RATE_LIMIT_MAX_AUTH_ATTEMPTS,
        RATE_WINDOW_MS,
      ))
    ) {
      return { rateLimited: true as const };
    }
    const token = bearerToken(c);
    if (!token) {
      await allowSharedRate(
        deps.prisma,
        `bsync:fail:${ip}`,
        RATE_LIMIT_MAX_AUTH_FAILURES,
        RATE_WINDOW_MS,
      );
      return { auth: null };
    }
    const auth = await authenticateBrowserSyncToken(deps.prisma, token);
    if (!auth) {
      const ok = await allowSharedRate(
        deps.prisma,
        `bsync:fail:${ip}`,
        RATE_LIMIT_MAX_AUTH_FAILURES,
        RATE_WINDOW_MS,
      );
      if (!ok) return { rateLimited: true as const };
      return { auth: null };
    }
    return { auth };
  }

  async function allowWrite(connectionId: string): Promise<boolean> {
    return allowSharedRate(
      deps.prisma,
      `bsync:write:${connectionId}`,
      RATE_LIMIT_MAX_WRITES,
      RATE_WINDOW_MS,
    );
  }

  app.get("/api/browser-sync/status", async (c) => {
    const check = await requireAuth(c);
    if ("rateLimited" in check) return c.json({ error: "Too many browser sync requests." }, 429);
    const { auth } = check;
    if (!auth) return c.json({ error: "Invalid or revoked browser sync token." }, 401);
    if (!auth.pairedAt) {
      const flipped = await markBrowserSyncPaired(deps.prisma, auth.id);
      if (flipped) await publish(auth.spaceId);
    }
    const status = await runAsSystem("read browser sync status", () =>
      readBrowserSyncStatus(deps.prisma, auth.spaceId, true, auth.userId),
    );
    return c.json({ ...status, spaceId: auth.spaceId, spaceName: auth.spaceName });
  });

  app.patch("/api/browser-sync/config", async (c) => {
    const check = await requireAuth(c);
    if ("rateLimited" in check) return c.json({ error: "Too many browser sync requests." }, 429);
    const { auth } = check;
    if (!auth) return c.json({ error: "Invalid or revoked browser sync token." }, 401);
    if (!(await allowWrite(auth.id))) {
      return c.json({ error: "Too many browser sync updates." }, 429);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body." }, 400);
    }
    const parsed = BrowserSyncConfigPatchSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? "Invalid config update." }, 400);
    }
    try {
      const status = await runAsSystem("update browser sync config", () =>
        updateBrowserSyncConnection(deps.prisma, auth.spaceId, parsed.data, auth.userId, auth.id),
      );
      await publish(auth.spaceId);
      return c.json({ ...status, spaceId: auth.spaceId, spaceName: auth.spaceName });
    } catch (error) {
      if (error instanceof ClientError) {
        return c.json({ error: error.message }, clientErrorStatus(error.code));
      }
      throw error;
    }
  });

  app.put("/api/browser-sync/sites", async (c) => {
    const check = await requireAuth(c);
    if ("rateLimited" in check) return c.json({ error: "Too many browser sync requests." }, 429);
    const { auth } = check;
    if (!auth) return c.json({ error: "Invalid or revoked browser sync token." }, 401);
    if (!(await allowWrite(auth.id))) {
      return c.json({ error: "Too many browser sync updates." }, 429);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body." }, 400);
    }
    const parsed = BrowserSyncUploadSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? "Invalid site payload." }, 400);
    }
    try {
      const result = await upsertBrowserSyncSites(
        deps.prisma,
        cipher,
        auth,
        parsed.data.sites,
        c.req.raw.signal,
      );
      await publish(auth.spaceId);
      return c.json({
        ...result.status,
        spaceId: auth.spaceId,
        spaceName: auth.spaceName,
        accepted: result.accepted,
        skipped: result.skipped,
      });
    } catch (error) {
      if (error instanceof ClientError) {
        return c.json({ error: error.message }, clientErrorStatus(error.code));
      }
      throw error;
    }
  });

  app.delete("/api/browser-sync/sites/:siteKey", async (c) => {
    const check = await requireAuth(c);
    if ("rateLimited" in check) return c.json({ error: "Too many browser sync requests." }, 429);
    const { auth } = check;
    if (!auth) return c.json({ error: "Invalid or revoked browser sync token." }, 401);
    if (!(await allowWrite(auth.id))) {
      return c.json({ error: "Too many browser sync updates." }, 429);
    }
    const siteKey = c.req.param("siteKey");
    try {
      const status = await runAsSystem("remove browser sync site", () =>
        removeBrowserSyncSite(deps.prisma, auth.spaceId, siteKey, auth.userId, auth.id),
      );
      await publish(auth.spaceId);
      return c.json({ ...status, spaceId: auth.spaceId, spaceName: auth.spaceName });
    } catch (error) {
      if (error instanceof ClientError) {
        return c.json({ error: error.message }, clientErrorStatus(error.code));
      }
      throw error;
    }
  });

  app.post("/api/browser-sync/disconnect", async (c) => {
    const check = await requireAuth(c);
    if ("rateLimited" in check) return c.json({ error: "Too many browser sync requests." }, 429);
    const { auth } = check;
    if (!auth) return c.json({ error: "Invalid or revoked browser sync token." }, 401);
    const revoked = await runAsSystem("disconnect browser sync", () =>
      disconnectBrowserSync(deps.prisma, auth.spaceId, auth.id),
    );
    if (!revoked) {
      return c.json({ error: "Invalid or revoked browser sync token." }, 401);
    }
    await bestEffort(
      "clear running browsers after extension disconnect",
      clearRunningSpaceBrowsers({ prisma: deps.prisma, sandbox: deps.sandbox }, auth.spaceId),
    );
    await publish(auth.spaceId);
    return c.json({ ok: true });
  });
}
