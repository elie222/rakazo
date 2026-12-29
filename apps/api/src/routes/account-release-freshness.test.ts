import { createRouterClient } from "@orpc/server";
import { afterEach, expect, it, vi } from "vitest";
import { loadEnv } from "../env.js";
import type { RouterDeps } from "../router.js";
import { createRouter, routerEnv } from "../router.js";

afterEach(() => vi.unstubAllGlobals());

it.each([
  { setting: undefined, requests: 2 },
  { setting: "false", requests: 0 },
])("makes $requests requests when RELEASE_CHECK_ENABLED is $setting", async (check) => {
  const fetch = vi.fn(async () => new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  const env = loadEnv({
    NODE_ENV: "test",
    DATABASE_URL: "postgres://localhost/test",
    GIT_SHA: "a".repeat(40),
    RAKAZO_ADMIN_EMAILS: "admin@rakazo.test",
    RELEASE_CHECK_ENABLED: check.setting,
  });
  const admin = { email: "admin@rakazo.test", emailVerified: true, deactivatedAt: null };
  const client = createRouterClient(
    createRouter({
      prisma: {
        space: { findUnique: async () => null },
        user: { findUnique: async () => admin, findUniqueOrThrow: async () => admin },
      },
      env: routerEnv(env),
    } as unknown as RouterDeps),
    {
      context: {
        actor: {
          spaceId: "space-1",
          userId: "user-1",
          email: admin.email,
          isDeploymentOwner: false,
        },
      },
    },
  );

  await expect(client.releaseFreshness()).resolves.toBeNull();
  expect(fetch).toHaveBeenCalledTimes(check.requests);
});
