import type { ProductAnalytics } from "@rakazo/adapter-kit";
import { DESKTOP_SSO_EVENT_PATH, DesktopSsoEvent } from "@rakazo/contracts";
import { enrichLogContext } from "@rakazo/logging";
import { Hono } from "hono";
import { z } from "zod";
import { requestClientIp } from "../http/client-ip.js";
import { parseJson, readBoundedBody } from "../http/http-body.js";
import { throttleKey, windowCounter } from "../http/window-counter.js";

const report = z.object({ name: DesktopSsoEvent, attempt: z.uuidv4() }).strict();

/** A fresh measurement id groups one browser round trip without using any auth material. */
export function desktopSsoRoutes(analytics?: ProductAnalytics) {
  const app = new Hono();
  const requests = windowCounter(60_000);
  app.post(DESKTOP_SSO_EVENT_PATH, async (c) => {
    if (requests(throttleKey(requestClientIp(c))) > 120) return c.body(null, 429);
    if (c.req.header("content-type") !== "application/json") return c.body(null, 415);
    const body = await readBoundedBody(c.req.raw, 256);
    if (body === null) return c.body(null, 413);
    const result = report.safeParse(parseJson(body));
    if (!result.success) return c.body(null, 400);
    const { name, attempt } = result.data;
    enrichLogContext({ "desktop.sso.event": name, "desktop.sso.attempt": attempt });
    analytics?.capture(`desktop-sso:${attempt}`, { name });
    return c.body(null, 204);
  });
  return app;
}
