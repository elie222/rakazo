import type { Context, Hono } from "hono";
import { z } from "zod";
import { ComputerIdentityError, managedContainer } from "./identity.js";
import { logRequestFailure } from "./request-failures.js";
import { configureManagedBrowserEgress } from "./screens.js";

const browserEgressRouteSchema = z.object({
  relay: z
    .string()
    .url()
    .max(2048)
    .refine((url) => url.startsWith("wss://"), "relay must use wss://"),
  hosts: z.array(z.string().min(1).max(253)).max(20),
  ticket: z.string().min(1).max(8192),
});

export function mountBrowserEgressRoutes(
  app: Hono,
  deps: {
    identityHeaders: (c: Context) => {
      botId?: string;
      spaceId?: string;
      screenId?: string;
      screenLeaseId?: string;
    };
  },
): void {
  app.post("/computers/:id/browser-egress", async (c) => {
    const headers = deps.identityHeaders(c);
    if (!headers.screenLeaseId) return c.json({ active: false });
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ error: "invalid browser egress route" }, 400);
    }
    const parsed = browserEgressRouteSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: "invalid browser egress route" }, 400);
    let containerFound = false;
    try {
      const id = c.req.param("id");
      const { container } = await managedContainer(id, headers.botId, headers.spaceId);
      containerFound = true;
      const result = await configureManagedBrowserEgress(
        id,
        container,
        headers.botId,
        headers.screenId,
        headers.screenLeaseId,
        parsed.data,
        c.req.raw.signal,
      );
      return c.json(result);
    } catch (error) {
      if (error instanceof ComputerIdentityError)
        return c.json({ error: "invalid computer identity" }, 403);
      if (
        !containerFound &&
        error &&
        typeof error === "object" &&
        "statusCode" in error &&
        error.statusCode === 404
      )
        return c.json({ error: "computer not found" }, 404);
      const message = error instanceof Error ? error.message : String(error);
      logRequestFailure(error);
      return c.json({ error: message }, 500);
    }
  });
}
