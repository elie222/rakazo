import { getLogger } from "@rakazo/logging";
import type { Hono } from "hono";
import { z } from "zod";
import { computerBrowserProxyPacUrl } from "./context.js";
import { runContainerCommand } from "./exec.js";
import { ComputerIdentityError, managedContainer } from "./identity.js";
import { logRequestFailure } from "./request-failures.js";
import { withComputerScreenLock } from "./screens.js";
import {
  BROWSER_EGRESS_PROXY_CONFIGURED_EXIT,
  configureBrowserEgressCommand,
} from "./supervisor-logic.js";

const browserEgressRouteSchema = z.object({
  relay: z.string().url(),
  ticket: z.string().min(1),
  hosts: z.array(z.string()),
});

/** Mounts `POST /computers/:id/browser-egress` so Docker computers can install per-run browser routes. */
export function mountBrowserEgressRoute(app: Hono): void {
  app.post("/computers/:id/browser-egress", async (c) => {
    const signal = c.req.raw.signal;
    signal.throwIfAborted();
    const parsed = browserEgressRouteSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: "Invalid browser egress request" }, 400);
    }
    const screenLeaseId = c.req.header("x-rakazo-screen-lease-id");
    if (!screenLeaseId) return c.json({ installed: false });
    const botId = c.req.header("x-rakazo-bot-id");
    const spaceId = c.req.header("x-rakazo-space-id");
    const screenId = c.req.header("x-rakazo-screen-id");
    const id = c.req.param("id");
    const screenKey = screenId || botId || id;
    try {
      const { container } = await managedContainer(id, botId, spaceId);
      const result = await withComputerScreenLock(id, () =>
        runContainerCommand(
          container,
          ["bash", "-c", configureBrowserEgressCommand(screenKey, screenLeaseId)],
          {
            env: [
              "HOME=/home/rakazo",
              "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
              ...(computerBrowserProxyPacUrl
                ? [`RAKAZO_BROWSER_PROXY_PAC_URL=${computerBrowserProxyPacUrl}`]
                : []),
            ],
            fileInput: Buffer.from(JSON.stringify({ ...parsed.data, lease: screenLeaseId })),
            timeoutMs: 60_000,
            signal,
          },
        ),
      );
      if (result.code === 78) return c.json({ installed: false });
      if (result.code === BROWSER_EGRESS_PROXY_CONFIGURED_EXIT) {
        getLogger().warn("computer.browser_routing_operator_proxy", { kind: "docker" });
        return c.json({ installed: false });
      }
      if (result.code !== 0) {
        throw new Error("Could not confirm the desktop browser route was installed.");
      }
      return c.json({ installed: true });
    } catch (error) {
      if (error instanceof ComputerIdentityError) {
        return c.json({ error: "invalid computer identity" }, 403);
      }
      logRequestFailure(error);
      return c.json({ error: "Could not confirm the desktop browser route was installed." }, 500);
    }
  });
}
