import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeSandboxProvider } from "@autobots/adapters";
import { LOCAL_SIGNUP_COOKIE, localSignupKey } from "@autobots/core/node/local-signup";
import { runAsSystem } from "@autobots/db";
import { expect, it } from "vitest";
import { sessionCookieHeader } from "../../../../packages/testkit/src/index.js";
import { createApp } from "../app.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const stackToken = "ab".repeat(32);

it.skipIf(!databaseUrl).each([
  { sandboxProvider: "docker", nativeToken: true, expected: true },
  { sandboxProvider: "docker", nativeToken: false, expected: false },
  { sandboxProvider: "local-vm", nativeToken: true, expected: true },
  { sandboxProvider: "fake", nativeToken: true, expected: false },
])("exposes native host choice only on a managed Docker instance (%j)", async (fixture) => {
  const dataDir = await mkdtemp(join(tmpdir(), "autobots-host-choice-"));
  const email = `host-choice-${fixture.sandboxProvider}-${fixture.nativeToken}@example.test`;
  const handles = await createApp({
    databaseUrl: databaseUrl!,
    dataDir,
    sandboxProvider: fixture.sandboxProvider,
    sandbox: new FakeSandboxProvider(),
    desktopStackToken: fixture.nativeToken ? stackToken : undefined,
    agentRuntime: "scripted",
    wakeupDriver: "memory",
    signupsEnabled: "true",
    signupAllowlist: "",
    webOrigin: "http://127.0.0.1:5173",
    authUrl: "http://127.0.0.1:5173",
  });
  try {
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://127.0.0.1:5173",
        cookie: `${LOCAL_SIGNUP_COOKIE}=${localSignupKey(stackToken)}`,
      },
      body: JSON.stringify({
        email,
        password: "test-password-123",
        name: "Host tester",
      }),
    });
    expect(signup.status).toBeLessThan(400);
    const cookie = sessionCookieHeader(signup);
    for (const procedure of ["me", "bootstrap"]) {
      const response = await handles.app.request(`/rpc/${procedure}`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie, origin: "http://127.0.0.1:5173" },
        body: JSON.stringify({ json: {} }),
      });
      expect(response.status).toBe(200);
      const { json } = await response.json();
      expect(procedure === "me" ? json : json.me).toMatchObject({
        canChooseHostComputer: fixture.expected,
        isDeploymentOwner: false,
      });
    }
  } finally {
    await runAsSystem("remove the host choice tester", () =>
      handles.prisma.user.deleteMany({ where: { email } }),
    );
    await handles.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});
