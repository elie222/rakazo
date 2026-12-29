import { isPrivateNetworkAddress } from "@rakazo/contracts/network-host";
import type { DatabaseOutage, PrismaClient } from "@rakazo/db";
import { databaseOutage, isPoolCheckoutTimeout } from "@rakazo/db";
import { logSinkHealth } from "@rakazo/logging";
import type { Context } from "hono";
import { Hono } from "hono";
import { socketPeer } from "./socket-peer.js";

/**
 * True when a request arrived directly from the deployment's own network (loopback or private
 * bridge) without proxy forwarding headers. An in-process request has no socket peer.
 */
export function isInternalRequest(c: Context): boolean {
  if (c.req.header("x-forwarded-for") || c.req.header("forwarded")) return false;
  const peer = socketPeer(c);
  if (peer !== undefined && !isPrivateNetworkAddress(unmapped(peer))) return false;
  return true;
}

interface ReadinessDatabaseCheck {
  check: () => Promise<unknown>;
  /** True when live scoped Postgres queries recently succeeded and no outage is active. */
  recentlyHealthy?: () => boolean;
}

/**
 * `/health` is public liveness, so it stays a constant body. Deployment details are for
 * operators on the API port: a caller on this deployment's own network (loopback, or the bridge
 * a published container port reports) whose request did not come through a forwarding proxy.
 */
export function healthRoutes(
  details: () => Record<string, unknown>,
  database?: (() => Promise<unknown>) | ReadinessDatabaseCheck,
) {
  const app = new Hono();
  const instanceId = crypto.randomUUID();
  const check = typeof database === "function" ? database : database?.check;
  const recentlyHealthy = typeof database === "function" ? undefined : database?.recentlyHealthy;
  // Require a live readiness probe to succeed before trusting recent traffic, so startup
  // diagnostics cannot mask a database that drops before the first /ready poll.
  let verifiedOnce = false;
  // One probe at a time: polls during a hung check wait on it instead of taking more connections.
  let inFlight: Promise<"ok" | "failed"> | null = null;
  const probe = (run: () => Promise<unknown>) => {
    inFlight ??= Promise.resolve()
      .then(run)
      .then(
        () => {
          verifiedOnce = true;
          return "ok" as const;
        },
        (error: unknown) => {
          // A queued probe timing out on local pool saturation while live scoped queries are
          // actively succeeding should not revoke initial verification and force another doomed
          // checkout under the same spike.
          if (!(isLocalPoolWaitTimeout(error) && recentlyHealthy?.())) verifiedOnce = false;
          return "failed" as const;
        },
      )
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };
  app.get("/ready", async (c) => {
    let databaseUp = true;
    if (check && !(verifiedOnce && recentlyHealthy?.())) {
      const outcome = await withinDeadline(probe(check));
      databaseUp =
        outcome === "ok" || (outcome === "timeout" && verifiedOnce && Boolean(recentlyHealthy?.()));
    }
    const degraded = details().degraded === true;
    const ok = !degraded && databaseUp;
    return c.json(
      { ok, degraded, ...(databaseUp ? {} : { database: "unreachable" }) },
      ok ? 200 : 503,
    );
  });
  app.get("/health", (c) => c.json({ ok: true }));
  app.get("/internal/health", (c) => {
    if (!isInternalRequest(c)) return c.notFound();
    return c.json({ ok: true, ...details(), instanceId, telemetry: logSinkHealth() });
  });
  return app;
}

export const DATABASE_CHECK_TIMEOUT_MS = 1500;

/** Recent database-backed traffic proves Postgres is reachable without queueing on a busy pool. */
export const DATABASE_RECENT_SUCCESS_MS = 10_000;

/** A dual-stack listener reports IPv4 peers as `::ffff:a.b.c.d`. */
function unmapped(address: string): string {
  return address.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
}

/** Readiness callers poll with short timeouts, so a hung database counts as unreachable. */
async function withinDeadline(
  check: Promise<"ok" | "failed">,
): Promise<"ok" | "failed" | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), DATABASE_CHECK_TIMEOUT_MS);
  });
  try {
    return await Promise.race([check, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Whether a probe failed waiting for a local pool connection rather than reaching Postgres. */
function isLocalPoolWaitTimeout(error: unknown): boolean {
  const seen = new Set<unknown>();
  const pending: unknown[] = [error];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    if (isPoolCheckoutTimeout(current)) return true;
    const fields = current as Record<string, unknown>;
    if (fields.code === "P2024") return true;
    pending.push(fields.cause, fields.meta, fields.driverAdapterError);
  }
  return false;
}

/** The statement timeout ends a stuck probe on the server too, freeing its connection. */
export function databaseProbe(
  prisma: PrismaClient,
  outage: Pick<DatabaseOutage, "recentlySucceeded"> = databaseOutage,
): ReadinessDatabaseCheck {
  return {
    recentlyHealthy: () => outage.recentlySucceeded(DATABASE_RECENT_SUCCESS_MS),
    check: () =>
      prisma.$transaction([
        prisma.$executeRaw`SET LOCAL statement_timeout = 1500`,
        prisma.$queryRaw`SELECT 1`,
      ]),
  };
}
