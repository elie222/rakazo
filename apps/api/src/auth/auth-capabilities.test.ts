import type { Auth } from "@rakazo/auth";
import type { Db } from "@rakazo/db";
import { Hono } from "hono";
import { expect, it } from "vitest";
import type { AppEnv } from "../env.js";
import { mountAuthCapabilities } from "./auth-capabilities.js";

it("tells a self-hosted server's sign-in page that signups are closed", async () => {
  const app = new Hono();
  mountAuthCapabilities(app, {
    env: {
      webOrigin: "http://127.0.0.1:5173",
      passkeyAppleAppIds: [],
      passkeyAndroidCertFingerprints: [],
    } as unknown as AppEnv,
    auth: {
      registrationOpen: () => false,
      emailCodeSignIn: false,
      passkeyRpId: null,
    } as unknown as Auth,
    email: undefined,
    billing: undefined,
    prisma: {} as Db,
  });
  const response = await app.request("/api/auth/capabilities");
  expect(await response.json()).toMatchObject({ registrationOpen: false });
});
