import type { ProductAnalytics } from "@rakazo/adapter-kit";
import { DESKTOP_SSO_EVENT_PATH, DesktopSsoEvent } from "@rakazo/contracts";
import { requestDeadline } from "@rakazo/core";
import { enrichLogContext } from "@rakazo/logging";
import { Hono } from "hono";
import { z } from "zod";
import { requestClientIp } from "../http/client-ip.js";
import { parseJson, readBoundedBytes } from "../http/http-body.js";
import { throttleKey, windowCounter } from "../http/window-counter.js";

const report = z
  .object({ name: DesktopSsoEvent, attempt: z.uuidv4(), at: z.number().int().positive() })
  .strict();

/** A fresh measurement id groups one browser round trip without using any auth material. */
export function desktopSsoRoutes(analytics?: ProductAnalytics) {
  const app = new Hono();
  const requests = windowCounter(60_000);
  app.post(DESKTOP_SSO_EVENT_PATH, async (c) => {
    if (requests(throttleKey(requestClientIp(c))) > 120) return c.body(null, 429);
    if (c.req.header("content-type") !== "application/json") return c.body(null, 415);
    const deadline = requestDeadline(5_000, "Sign-in report timed out", c.req.raw.signal);
    let body: Uint8Array | null;
    try {
      body = await readBoundedBytes(c.req.raw, 256, deadline.signal, {
        preallocateFromContentLength: false,
      });
    } catch (error) {
      if (deadline.signal.aborted) return c.body(null, 408);
      throw error;
    } finally {
      deadline.dispose();
    }
    if (body === null) return c.body(null, 413);
    const result = report.safeParse(parseJson(new TextDecoder().decode(body)));
    if (!result.success) return c.body(null, 400);
    const { name, attempt, at } = result.data;
    const now = Date.now();
    const observed = Math.abs(now - at) <= 300_000 ? at : now;
    enrichLogContext({
      "desktop.sso.event": name,
      "desktop.sso.attempt": attempt,
      "desktop.sso.observed_at": observed,
    });
    analytics?.capture(`desktop-sso:${attempt}`, { name }, { id: attempt, at: new Date(observed) });
    return c.body(null, 204);
  });
  return app;
}
