import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { deferred } from "@rakazo/core/test-async";
import { createDb, runAsSystem, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { credentialDigest } from "../secrets/credential-digest.js";
import { PrismaPushTokenStore, PushSessionEndedError } from "./push-token-store.js";

const suite = process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;
suite("database push registrations", () => {
  let a: ReturnType<typeof createDb>;
  let b: ReturnType<typeof createDb>;
  let api: PrismaPushTokenStore;
  let worker: PrismaPushTokenStore;
  const prefix = `push-fixture-${randomUUID()}`;
  const user = (id: string) => `${prefix}-${id}`;
  const session = (id: string) => `${prefix}-session-${id}`;
  const token = (id: string) => `ExponentPushToken[${prefix}-${id}]`;
  beforeAll(async () => {
    a = createDb(process.env.DATABASE_URL!);
    b = createDb(process.env.DATABASE_URL!);
    api = new PrismaPushTokenStore(a.prisma, "offline-push-encryption-key");
    worker = new PrismaPushTokenStore(b.prisma, "offline-push-encryption-key");
    await runAsSystem("seed push registration fixtures", async () => {
      for (const id of ["a", "b", "c"]) {
        await a.prisma.user.create({
          data: { id: user(id), name: "Fixture", email: `${user(id)}@example.invalid` },
        });
        await a.prisma.session.create({
          data: {
            id: session(id),
            token: session(id),
            userId: user(id),
            expiresAt: new Date(Date.now() + 3600_000),
          },
        });
      }
      await a.prisma.session.create({
        data: {
          id: session("a2"),
          token: session("a2"),
          userId: user("a"),
          expiresAt: new Date(Date.now() + 3600_000),
        },
      });
    });
  });
  beforeEach(async () => {
    await runAsSystem("clear fixture push registrations", () =>
      a.prisma.pushRegistration.deleteMany({ where: { userId: { startsWith: prefix } } }),
    );
  });
  afterAll(async () => {
    if (!a) return;
    await runAsSystem("remove push registration fixtures", () =>
      a.prisma.user.deleteMany({ where: { id: { startsWith: prefix } } }),
    );
    await Promise.all([a.pool.end(), b.pool.end()]);
  });

  it("shares encrypted registrations across independent connections and restricts row access", async () => {
    await api.save(user("a"), token("a"), session("a"));
    expect(await worker.list(user("a"))).toEqual([{ token: token("a"), sessionId: session("a") }]);
    const row = await runAsSystem("inspect fixture ciphertext", () =>
      a.prisma.pushRegistration.findFirstOrThrow({ where: { userId: user("a") } }),
    );
    expect(row.ciphertext).not.toContain(token("a"));
    expect(row.tokenDigest).toBe(credentialDigest(token("a")));
    await runAsTenant({ userId: user("b"), spaceId: "unused" }, async () => {
      expect(await a.prisma.pushRegistration.findMany()).toEqual([]);
    });
  });

  it("keeps the native presentation capability across replicas and clears it on legacy registration", async () => {
    await api.save(user("a"), token("a"), session("a"), "android_sender");
    expect((await worker.list(user("a")))[0]?.presentation).toBe("android_sender");
    await api.save(user("a"), token("a"), session("a"));
    expect((await worker.list(user("a")))[0]?.presentation).toBeUndefined();
  });

  it("serializes concurrent device handovers so only one account owns a token", async () => {
    await Promise.all([
      api.save(user("a"), token("shared"), session("a")),
      worker.save(user("b"), token("shared"), session("b")),
      api.save(user("c"), token("shared"), session("c")),
    ]);
    const registrations = await Promise.all([
      api.list(user("a")),
      worker.list(user("b")),
      api.list(user("c")),
    ]);
    expect(registrations.flat()).toHaveLength(1);
  });

  it("keeps newer registrations when an old receipt or logout arrives", async () => {
    await api.save(user("a"), token("a"), session("a"));
    await worker.save(user("a"), token("new"), session("a2"));
    await api.remove(user("a"), credentialDigest(token("a")));
    await api.endSession(user("a"), session("a"));
    expect((await worker.list(user("a")))[0]?.token).toBe(token("new"));
    await api.remove(user("a"), credentialDigest(token("new")));
    expect(await worker.list(user("a"))).toEqual([]);
  });

  it("keeps every device an account signs in on and signs each out on its own", async () => {
    await api.save(user("a"), token("phone"), session("a"));
    await worker.save(user("a"), token("tablet"), session("a2"));
    const tokens = async () => (await api.list(user("a"))).map((row) => row.token).sort();
    expect(await tokens()).toEqual([token("phone"), token("tablet")].sort());
    await worker.endSession(user("a"), session("a"));
    expect(await api.list(user("a"))).toEqual([
      { token: token("tablet"), sessionId: session("a2") },
    ]);
  });

  it("replaces a device's rotated token instead of pushing to both", async () => {
    await api.save(user("a"), token("phone"), session("a"));
    await worker.save(user("a"), token("tablet"), session("a2"));
    await api.save(user("a"), token("phone-rotated"), session("a"));
    expect((await api.list(user("a"))).map((row) => row.token).sort()).toEqual(
      [token("phone-rotated"), token("tablet")].sort(),
    );
  });

  it("retargets only the replaced session and cannot reclaim a handed-over device", async () => {
    await api.save(user("a"), token("shared"), session("a"));
    await worker.endSession(user("a"), session("a"), session("a2"));
    await api.endSession(user("a"), session("a"));
    expect((await worker.list(user("a")))[0]?.sessionId).toBe(session("a2"));
    await worker.save(user("b"), token("shared"), session("b"));
    await api.endSession(user("a"), session("a2"), session("a"));
    expect(await api.list(user("a"))).toEqual([]);
    expect((await worker.list(user("b")))[0]?.token).toBe(token("shared"));
  });

  it("imports only unclaimed devices and accounts, including concurrent imports", async () => {
    await api.save(user("b"), token("owned"), session("b"));
    expect(await worker.importLegacy(user("a"), token("owned"), session("a"))).toBe(false);
    expect(await worker.list(user("a"))).toEqual([]);
    expect((await api.list(user("b")))[0]?.token).toBe(token("owned"));
    expect(await worker.importLegacy(user("b"), token("stale"), session("b"))).toBe(false);
    expect((await api.list(user("b")))[0]?.token).toBe(token("owned"));
    const imported = await Promise.all([
      api.importLegacy(user("a"), token("unclaimed"), session("a")),
      worker.importLegacy(user("c"), token("unclaimed"), session("c")),
    ]);
    expect(imported.filter(Boolean)).toHaveLength(1);
  });

  it("lets authenticated registration win a race with legacy import", async () => {
    await Promise.all([
      api.importLegacy(user("a"), token("racing"), session("a")),
      worker.save(user("b"), token("racing"), session("b")),
    ]);
    expect(await api.list(user("a"))).toEqual([]);
    expect((await worker.list(user("b")))[0]?.token).toBe(token("racing"));
  });

  it("rejects expired, missing and another account's sessions without stealing tokens", async () => {
    await api.save(user("a"), token("shared"), session("a"));
    for (const invalid of [session("missing"), session("a")])
      await expect(worker.save(user("b"), token("shared"), invalid)).rejects.toBeInstanceOf(
        PushSessionEndedError,
      );
    await runAsSystem("expire fixture session", () =>
      a.prisma.session.update({ where: { id: session("c") }, data: { expiresAt: new Date(0) } }),
    );
    await expect(worker.save(user("c"), token("shared"), session("c"))).rejects.toBeInstanceOf(
      PushSessionEndedError,
    );
    expect((await api.list(user("a")))[0]?.token).toBe(token("shared"));
  });

  it("does not publish a registration after a concurrent session deletion commits", async () => {
    const ready = deferred();
    const hold = deferred();
    const deletion = runAsSystem("delete fixture session concurrently", () =>
      a.prisma.$transaction(async (tx) => {
        await tx.session.delete({ where: { id: session("a2") } });
        ready.resolve();
        await hold.promise;
      }),
    );
    await ready.promise;
    const registering = worker.save(user("a"), token("late"), session("a2"));
    // Attach rejection handling before releasing the blocked registration.
    const rejected = expect(registering).rejects.toBeInstanceOf(PushSessionEndedError);
    hold.resolve();
    await deletion;
    await rejected;
    expect(await api.list(user("a"))).toEqual([]);
  });

  it("still reaches a second Mac when one token is unreadable", async () => {
    const other = session("other-mac");
    await runAsSystem("add another Mac", () =>
      a.prisma.session.create({
        data: {
          id: other,
          token: other,
          userId: user("b"),
          expiresAt: new Date(Date.now() + 3600_000),
        },
      }),
    );
    const bad = "12".repeat(32);
    const good = "34".repeat(32);
    await api.saveDesktop(user("b"), bad, session("b"));
    await runAsSystem("corrupt one encrypted token", () =>
      a.prisma.desktopPushDevice.update({
        where: { id: credentialDigest(bad) },
        data: { ciphertext: "invalid" },
      }),
    );
    await expect(worker.desktopTargets(user("b"), "space-1")).rejects.toThrow("decrypt");
    await api.saveDesktop(user("b"), good, other);
    expect(await worker.desktopTargets(user("b"), "space-1")).toMatchObject([{ token: good }]);
    await api.endSession(user("b"), other);
    await api.endSession(user("b"), session("b"));
  });

  it("ignores a late rejection of a token the same Mac registered again", async () => {
    const mac = "cd".repeat(32);
    await api.saveDesktop(user("b"), mac, session("b"));
    const [old] = await worker.desktopTargets(user("b"), "space-1");
    await api.saveDesktop(user("b"), mac, session("b"));
    await worker.removeDesktop(user("b"), old!);
    const [current] = await worker.desktopTargets(user("b"), "space-1");
    expect(current?.token).toBe(mac);
    await worker.removeDesktop(user("b"), current!);
    expect(await api.hasDesktopTarget(user("b"), "space-1")).toBe(false);
  });

  it("leaves the old alert stream behind when a Mac changes sessions", async () => {
    const replacement = session("replacement");
    await runAsSystem("create a replacement session", () =>
      a.prisma.session.create({
        data: {
          id: replacement,
          token: replacement,
          userId: user("a"),
          expiresAt: new Date(Date.now() + 3600_000),
        },
      }),
    );
    const mac = "ab".repeat(32);
    await api.saveDesktop(user("a"), mac, session("a"));
    await api.markDesktopLive(user("a"), session("a"), {
      spaceId: "space-1",
      since: new Date(1000),
      until: new Date(Date.now() + 60_000),
    });
    await api.endSession(user("a"), session("a"), replacement);
    expect(await worker.hasDesktopTarget(user("a"), "space-1")).toBe(true);
    await api.endSession(user("a"), replacement);
    expect(await worker.hasDesktopTarget(user("a"), "space-1")).toBe(false);
  });

  it("keeps desktop tokens per owner, skips apps live in a Space, and revokes them at sign-out", async () => {
    const desktopToken = `${"ab".repeat(32)}`;
    await api.saveDesktop(user("a"), desktopToken, session("a"));
    // Never marked live: the nullable live columns must not hide it.
    expect(await worker.desktopTargets(user("a"), "space-1")).toMatchObject([
      { id: credentialDigest(desktopToken), token: desktopToken },
    ]);
    await worker.markDesktopLive(user("a"), session("a"), {
      spaceId: "space-1",
      since: new Date(1000),
      until: new Date(Date.now() + 60_000),
    });
    expect(await api.desktopTargets(user("a"), "space-1")).toEqual([]);
    expect(await api.desktopTargets(user("a"), "space-2")).toHaveLength(1);
    // The Mac opened between publishing the alert and looking up its push target.
    expect(await api.desktopTargets(user("a"), "space-1", null)).toHaveLength(1);
    expect(await api.desktopTargets(user("a"), "space-1", new Date(999))).toHaveLength(1);
    expect(await api.desktopTargets(user("a"), "space-1", new Date(1001))).toEqual([]);
    await worker.markDesktopLive(user("a"), session("a"), {
      spaceId: "space-1",
      since: new Date(1000),
      until: new Date(Date.now() - 1),
    });
    expect(await api.desktopTargets(user("a"), "space-1")).toHaveLength(1);
    await expect(
      worker.saveDesktop(user("b"), desktopToken.toUpperCase(), session("b")),
    ).rejects.toMatchObject({ kind: "CONFLICT" });
    expect(await api.desktopTargets(user("a"), "space-1")).toHaveLength(1);
    // Signing out releases the Mac for another account.
    await api.endSession(user("a"), session("a"));
    await worker.saveDesktop(user("b"), desktopToken.toUpperCase(), session("b"));
    expect(await api.desktopTargets(user("a"), "space-1")).toEqual([]);
    expect(await api.desktopTargets(user("b"), "space-1")).toHaveLength(1);
    const ciphertext = await runAsSystem("read the sealed desktop token", () =>
      a.prisma.desktopPushDevice.findUnique({ where: { id: credentialDigest(desktopToken) } }),
    );
    expect(ciphertext?.ciphertext).not.toContain(desktopToken);
    await api.endSession(user("b"), session("b"));
    expect(await worker.desktopTargets(user("b"), "space-1")).toEqual([]);
    // An older stream ending after a newer one wrote its mark leaves the newer mark alone.
    await api.saveDesktop(user("a"), desktopToken, session("a"));
    const newer = new Date(Date.now() + 60_000);
    await api.markDesktopLive(user("a"), session("a"), {
      spaceId: "space-1",
      since: new Date(1000),
      until: newer,
    });
    await worker.markDesktopLive(user("a"), session("a"), {
      spaceId: "space-2",
      since: new Date(500),
      until: new Date(newer.getTime() + 5000),
    });
    await worker.markDesktopLive(user("a"), session("a"), null, new Date(Date.now() - 5_000));
    expect(await api.desktopTargets(user("a"), "space-1")).toEqual([]);
    // Registering again from the same app keeps the mark its open stream set.
    await worker.saveDesktop(user("a"), desktopToken, session("a"));
    expect(await api.desktopTargets(user("a"), "space-1")).toEqual([]);
    expect(await api.hasDesktopTarget(user("a"), "space-1")).toBe(false);
    expect(await api.hasDesktopTarget(user("a"), "space-2")).toBe(true);
    await worker.markDesktopLive(user("a"), session("a"), null, newer);
    expect(await api.hasDesktopTarget(user("a"), "space-1")).toBe(true);
    // A new token from the same signed-in app replaces its old one and keeps its live mark,
    // which the open stream still clears by the time it wrote.
    const marked = new Date(Date.now() + 60_000);
    await api.markDesktopLive(user("a"), session("a"), {
      spaceId: "space-1",
      since: new Date(1000),
      until: marked,
    });
    const rotated = "cd".repeat(32);
    await api.saveDesktop(user("a"), rotated, session("a"));
    expect(await worker.desktopTargets(user("a"), "space-1")).toEqual([]);
    await worker.markDesktopLive(user("a"), session("a"), null, marked);
    expect(await worker.desktopTargets(user("a"), "space-1")).toMatchObject([
      { id: credentialDigest(rotated), token: rotated },
    ]);
    // A session that expires while the app is closed stops its pushes too.
    expect(await worker.desktopTargets(user("a"), "space-1")).toHaveLength(1);
    await runAsSystem("expire the desktop's session", () =>
      a.prisma.session.update({ where: { id: session("a") }, data: { expiresAt: new Date(0) } }),
    );
    try {
      expect(await worker.desktopTargets(user("a"), "space-1")).toEqual([]);
      await expect(worker.saveDesktop(user("b"), rotated, session("b"))).resolves.toBe(true);
      await worker.endSession(user("b"), session("b"));
    } finally {
      // The sessions are shared by the whole file: later tests sign in with this one.
      await runAsSystem("restore the desktop's session", () =>
        a.prisma.session.update({
          where: { id: session("a") },
          data: { expiresAt: new Date(Date.now() + 3600_000) },
        }),
      );
    }
  });

  it("removes a handed-over or unregistered device from the table the previous release sends from", async () => {
    const migration = (name: string) =>
      readFileSync(
        new URL(`../../../db/prisma/migrations/${name}/migration.sql`, import.meta.url),
        "utf8",
      );
    const previous = migration("20261226120000_push_registrations");
    const owner = createDb(process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL!);
    const legacy = async () =>
      (
        await owner.pool.query<{ userId: string }>(
          'SELECT "userId" FROM "push_tokens" WHERE "userId" LIKE $1 ORDER BY "userId"',
          [`${prefix}%`],
        )
      ).rows.map((row) => row.userId);
    const sendFromPreviousRelease = async (id: string, device: string) => {
      const row = await runAsSystem("read fixture registration", () =>
        a.prisma.pushRegistration.findFirstOrThrow({
          where: { userId: user(id), tokenDigest: credentialDigest(token(device)) },
        }),
      );
      await owner.pool.query(
        'INSERT INTO "push_tokens" ("userId", "ciphertext", "tokenDigest", "sessionId", "updatedAt") VALUES ($1, $2, $3, $4, now())',
        [row.userId, row.ciphertext, row.tokenDigest, row.sessionId],
      );
    };
    try {
      // The database as the previous release left it, partway through the deploy.
      await owner.pool.query(`
        CREATE TABLE "push_tokens" (
          "userId" TEXT NOT NULL PRIMARY KEY REFERENCES "user"("id") ON DELETE CASCADE,
          "ciphertext" TEXT NOT NULL,
          "tokenDigest" TEXT NOT NULL UNIQUE,
          "sessionId" TEXT NOT NULL,
          "updatedAt" TIMESTAMP(3) NOT NULL,
          "presentation" TEXT
        );
        GRANT SELECT, INSERT, UPDATE, DELETE ON "push_tokens" TO PUBLIC;
        ${previous.slice(previous.indexOf("CREATE FUNCTION push_tokens_mirror"))}
        ${migration("20261231130000_push_registrations_unmirror")}`);

      await api.save(user("a"), token("shared"), session("a"));
      await sendFromPreviousRelease("a", "shared");
      expect(await legacy()).toEqual([user("a")]);
      expect(await api.list(user("a"))).toHaveLength(1);

      await worker.save(user("b"), token("shared"), session("b"));
      expect(await legacy()).toEqual([]);
      await sendFromPreviousRelease("b", "shared");
      expect(await legacy()).toEqual([user("b")]);
      await api.remove(user("b"), credentialDigest(token("shared")));
      expect(await legacy()).toEqual([]);
    } finally {
      await owner.pool.query(`
        DROP TRIGGER IF EXISTS push_registrations_unmirror ON "push_registrations";
        DROP FUNCTION IF EXISTS push_registrations_unmirror();
        DROP TABLE IF EXISTS "push_tokens";
        DROP FUNCTION IF EXISTS push_tokens_mirror();`);
      await owner.pool.end();
    }
  });
});
