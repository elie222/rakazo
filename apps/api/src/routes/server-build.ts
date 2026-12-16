import { createReleaseFreshness } from "@rakazo/adapters";
import { requireAdmin } from "../auth/admins.js";
import { serverVersion } from "../http/server-version.js";
import type { RouterContext } from "./context.js";

/** What this server was built from, and how far that is behind the newest release. */
export function serverBuildRoutes({ deps, authed }: RouterContext) {
  const releaseFreshness = createReleaseFreshness({ revision: deps.env?.gitSha });

  return {
    serverVersion: authed.serverVersion.handler(() => ({ version: serverVersion })),
    releaseFreshness: authed.releaseFreshness.handler(async ({ context }) => {
      await requireAdmin(deps, context.actor.userId);
      return releaseFreshness();
    }),
  };
}
