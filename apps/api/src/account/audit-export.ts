import type { Actor } from "@autobots/contracts";
import { AuditEventFilterSchema } from "@autobots/contracts";
import type { PrismaClient } from "@autobots/db";
import { auditLogAccess, auditLogScope, exportAuditEvents, recordAuditEvent } from "@autobots/db";
import type { Hono } from "hono";
import type { isTrustedOrigin } from "../auth/trusted-origins.js";
import { cookieAuthenticated, crossSiteCookieGet } from "../http/rpc-route.js";

/**
 * `GET /api/audit-events/export`: the organization's audit log as JSON Lines, newest first. A
 * member who is not an owner or admin gets only their own events.
 */
export function mountAuditExportRoute(
  app: Hono,
  deps: {
    prisma: PrismaClient;
    sessionActor: (request: Request) => Promise<Actor | null>;
    env: Parameters<typeof isTrustedOrigin>[1];
  },
): void {
  app.get("/api/audit-events/export", async (c) => {
    const headers = { "cache-control": "no-store" };
    // A page on another site can start this download with the browser's cookies, which would
    // record an export, so it is refused before the session is read. Requiring `x-autobots-space-id`
    // also blocks plain-HTTP LAN navigations where browsers omit Fetch Metadata headers.
    if (
      crossSiteCookieGet(c.req.raw, deps.env) ||
      (cookieAuthenticated(c.req.raw) && !c.req.raw.headers.get("x-autobots-space-id")?.trim())
    ) {
      return c.text("Forbidden", 403, headers);
    }
    const actor = await deps.sessionActor(c.req.raw);
    if (!actor) return c.text("Unauthorized", 401, headers);
    const access = await auditLogAccess(deps.prisma, actor);
    if (!access) return c.text("Forbidden", 403, headers);
    const parsed = AuditEventFilterSchema.safeParse(c.req.query());
    if (!parsed.success) return c.text("Invalid filter", 400, headers);
    const filter = auditLogScope(access, parsed.data);
    await recordAuditEvent({
      action: "audit_log.exported",
      actor: { type: "user", id: actor.userId },
      organizationId: access.organizationId,
      metadata: filter,
    });
    const lines = exportAuditEvents(deps.prisma, access.organizationId, filter);
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await lines.next();
        if (next.done) controller.close();
        else controller.enqueue(encoder.encode(next.value));
      },
      async cancel() {
        await lines.return(undefined);
      },
    });
    return new Response(body, {
      headers: {
        ...headers,
        "content-type": "application/x-ndjson",
        "content-disposition": `attachment; filename="autobots-audit-log-${new Date().toISOString().slice(0, 10)}.jsonl"`,
      },
    });
  });
}
