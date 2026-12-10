import { randomUUID } from "node:crypto";
import { LOCAL_COMPUTER_HOST_PATH, LOCAL_SETTINGS_TOKEN_HEADER } from "@rakazo/contracts";
import { asSystem, bootstrapUserSpace, createDb, runAsSystem } from "@rakazo/db";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mountLocalComputerHost } from "./local-settings.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
it.skipIf(!databaseUrl)(
  "limits the native capability to host choice under RLS without accessing a user profile",
  async () => {
    const db = createDb(databaseUrl!);
    const system = asSystem(db.prisma);
    const userId = randomUUID();
    let spaceId: string | undefined;
    const token = "ab".repeat(32);
    try {
      await system.user.create({
        data: {
          id: userId,
          name: "Local account",
          email: "local-capability@example.test",
          emailVerified: false,
        },
      });
      ({ spaceId } = await runAsSystem("local capability fixture", () =>
        bootstrapUserSpace(db.prisma, { id: userId }),
      ));
      await system.deploymentSettings.update({
        where: { id: "default" },
        data: { ownerUserId: userId },
      });
      const app = new Hono();
      mountLocalComputerHost(app, { token, sandboxProvider: "docker", prisma: db.prisma });
      for (const procedure of ["me", "models/list", "models/connect"]) {
        const denied = await app.request(`/api/desktop-settings/rpc/${procedure}`, {
          method: "POST",
          headers: { [LOCAL_SETTINGS_TOKEN_HEADER]: token },
          body: "{}",
        });
        expect(denied.status).toBe(403);
      }
      expect(
        (
          await app.request(LOCAL_COMPUTER_HOST_PATH, {
            method: "POST",
            headers: { cookie: "session=fake" },
            body: '{"computerHost":"this-mac"}',
          })
        ).status,
      ).toBe(401);
      const saved = await app.request(LOCAL_COMPUTER_HOST_PATH, {
        method: "POST",
        headers: { [LOCAL_SETTINGS_TOKEN_HEADER]: token },
        body: '{"computerHost":"this-mac"}',
      });
      expect(saved.status).toBe(200);
      expect(
        await system.deploymentSettings.findUnique({ where: { id: "default" } }),
      ).toMatchObject({ computerHost: "this-mac" });
    } finally {
      if (spaceId) await system.organization.delete({ where: { id: spaceId } });
      await system.user.deleteMany({ where: { id: userId } });
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  },
);

const pause = () => new Promise((resolve) => setTimeout(resolve, 50));

describe.skipIf(!databaseUrl)("native host grant period", () => {
  let db: ReturnType<typeof createDb>;
  let prisma: ReturnType<typeof createDb>["prisma"];
  const token = "cd".repeat(32);
  let app: Hono;

  beforeAll(() => {
    db = createDb(databaseUrl!);
    prisma = db.prisma;
    app = new Hono();
    mountLocalComputerHost(app, { token, sandboxProvider: "docker", prisma });
  });

  afterAll(async () => {
    if (!db) return;
    await prisma.$disconnect();
    await db.pool.end();
  });

  function post(body: unknown) {
    return app.request(LOCAL_COMPUTER_HOST_PATH, {
      method: "POST",
      headers: { [LOCAL_SETTINGS_TOKEN_HEADER]: token },
      body: JSON.stringify(body),
    });
  }

  function readHost() {
    return runAsSystem("read host choice", () =>
      prisma.deploymentSettings.findUnique({
        where: { id: "default" },
        select: { computerHost: true, computerHostEnabledAt: true, updatedAt: true },
      }),
    );
  }

  it("host-new-grant-restarts-epoch-when-already-this-mac", async () => {
    expect((await post({ computerHost: "this-mac" })).status).toBe(200);
    const before = await readHost();
    if (!before?.computerHostEnabledAt)
      throw new Error("host access did not record when it turned on");
    await pause();
    expect((await post({ computerHost: "this-mac", newGrant: true })).status).toBe(200);
    const after = await readHost();
    expect(after?.computerHost).toBe("this-mac");
    if (!after?.computerHostEnabledAt)
      throw new Error("fresh grant did not record when it turned on");
    expect(after.computerHostEnabledAt.getTime()).toBeGreaterThan(
      before.computerHostEnabledAt.getTime(),
    );
  });

  it("host-plain-resave-keeps-epoch", async () => {
    expect((await post({ computerHost: "this-mac" })).status).toBe(200);
    const first = await readHost();
    if (!first?.computerHostEnabledAt)
      throw new Error("host access did not record when it turned on");
    await pause();
    expect((await post({ computerHost: "this-mac" })).status).toBe(200);
    const second = await readHost();
    expect(second?.computerHost).toBe("this-mac");
    expect(second?.computerHostEnabledAt).toEqual(first.computerHostEnabledAt);
    expect(second!.updatedAt.getTime()).toBeGreaterThan(first.updatedAt.getTime());
  });

  it("host-new-grant-stamps-when-host-was-docker-or-unset", async () => {
    await runAsSystem("clear host choice", () =>
      prisma.deploymentSettings.deleteMany({ where: { id: "default" } }),
    );
    expect(await readHost()).toBeNull();
    expect((await post({ computerHost: "this-mac", newGrant: true })).status).toBe(200);
    const fromUnset = await readHost();
    expect(fromUnset?.computerHost).toBe("this-mac");
    expect(fromUnset?.computerHostEnabledAt).toBeInstanceOf(Date);

    await runAsSystem("switch host to docker", () =>
      prisma.deploymentSettings.update({
        where: { id: "default" },
        data: { computerHost: "docker" },
      }),
    );
    const docker = await readHost();
    expect(docker?.computerHost).toBe("docker");
    expect(docker?.computerHostEnabledAt).toBeNull();
    expect((await post({ computerHost: "this-mac", newGrant: true })).status).toBe(200);
    const fromDocker = await readHost();
    expect(fromDocker?.computerHost).toBe("this-mac");
    expect(fromDocker?.computerHostEnabledAt).toBeInstanceOf(Date);
  });

  it("host-new-grant-flag-is-validated", async () => {
    expect((await post({ computerHost: "this-mac" })).status).toBe(200);
    const before = await readHost();
    if (!before?.computerHostEnabledAt)
      throw new Error("host access did not record when it turned on");
    for (const body of [
      { computerHost: "this-mac", newGrant: "yes" },
      { computerHost: "docker", newGrant: true },
    ]) {
      expect((await post(body)).status).toBe(400);
      expect(await readHost()).toEqual(before);
    }
    expect((await post({ computerHost: "this-mac", newGrant: false })).status).toBe(200);
    const after = await readHost();
    expect(after?.computerHost).toBe("this-mac");
    expect(after?.computerHostEnabledAt).toEqual(before.computerHostEnabledAt);
  });
});
