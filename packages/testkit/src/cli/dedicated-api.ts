import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { createApp } from "@rakazo/api/app";
import { drainUnscopedDatabaseAccess } from "@rakazo/db";

if (
  !process.send ||
  !process.env.E2E_API_DATABASE_URL ||
  process.env.AGENT_RUNTIME !== "scripted"
) {
  throw new Error("Start the dedicated API from the scripted Playwright harness");
}

// Only the shared harness should claim background work for other specs.
const handles = await createApp({ wakeupDriver: "graphile" });
const server = serve({ fetch: handles.app.fetch, port: 0, hostname: "127.0.0.1" }, ({ port }) =>
  process.send?.(port),
) as Server;

async function shutdown() {
  process.off("disconnect", shutdown);
  server.close();
  // Open event streams would otherwise hold the stop until they time out.
  server.closeAllConnections();
  await handles.stop();
  const unscoped = drainUnscopedDatabaseAccess();
  if (unscoped.length) {
    throw new Error(
      `Database access without a tenant or system context:\n\n${unscoped.join("\n\n")}`,
    );
  }
  process.exit(0);
}
process.once("SIGTERM", shutdown);
process.once("disconnect", shutdown);
