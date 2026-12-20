import { createHmac, randomUUID } from "node:crypto";
import type { UserDeviceHub, UserDeviceRevokeReason, UserDevices } from "@rakazo/adapters";
import {
  browserEgressApproval,
  browserEgressBotScope,
  createUserDeviceToken,
  desktopHasBrowserApproval,
  hashUserDeviceToken,
  listPhones,
  lockBrowserEgressPairing,
  USER_DEVICE_LIMIT,
} from "@rakazo/adapters";
import type { UserDeviceList, UserDevicePairResponse } from "@rakazo/contracts";
import {
  BROWSER_EGRESS_BOTS_PATH,
  BrowserEgressActivation,
  BrowserEgressConsent,
  BrowserEgressConsentProof,
  PAIRED_DEVICE_KIND,
  PAIRING_KEY_TAKEN,
  USER_DEVICE_CONNECT_PATH,
  USER_DEVICE_PAIR_PATH,
  USER_DEVICE_PATH,
  USER_DEVICE_SESSION_PATH,
  userDevicePairRequest,
} from "@rakazo/contracts";
import { deadlineSignal, withAbort } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  accountPreferencesChangesScope,
  lockOwner,
  Prisma,
  recordSecurityEvent,
  runAsSystem,
  runAsSystemInTransaction,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { Hono } from "hono";
import { mountUserDeviceForwardingRoutes } from "../devices/desktop-forwarding.js";
import { parseJson, readBoundedBody } from "../http/http-body.js";

export interface UserDeviceRouteDeps {
  prisma: PrismaClient;
  hub: UserDeviceHub;
  devices: UserDevices;
  forwardSecret: string;
  pairingSecret: string;
  browserEgressEnabled?: boolean;
  publishSpaceChange?: ThreadEvents["publishSpaceChange"];
  session: (request: Request) => Promise<{ userId: string; sessionId: string } | null>;
  trustedOrigin: (origin: string) => boolean;
}

export type DeviceStore = Pick<UserDeviceRouteDeps, "prisma" | "devices" | "publishSpaceChange">;

async function devicesChanged(
  publishSpaceChange: DeviceStore["publishSpaceChange"],
  userId: string,
) {
  await publishSpaceChange?.(accountPreferencesChangesScope(userId), "preferences");
}

function browserConsentRevision(setting: Prisma.JsonValue) {
  if (!setting || typeof setting !== "object" || Array.isArray(setting)) return null;
  return (
    BrowserEgressConsent.shape.revision.safeParse(setting.activationRevision ?? setting.revision)
      .data ?? null
  );
}

async function revokeDevice(
  { prisma, devices, publishSpaceChange }: DeviceStore,
  deviceId: string,
  userId: string,
  by: "owner" | "device" | "session",
  options: {
    /** For a session revoke, the sign-in it was selected under; a device tied since is left alone. */
    sessionId?: string | null;
    background?: boolean;
  } = {},
) {
  const { sessionId, background } = options;
  const { count } = await runAsSystem("revoke a user device", () =>
    prisma.userDevice.updateMany({
      where: {
        id: deviceId,
        userId,
        revokedAt: null,
        ...(by === "session" ? { sessionId } : {}),
        // A computer's own token revokes only itself; a phone leaves through its owner's sign-in.
        ...(by === "device" ? { kind: PAIRED_DEVICE_KIND.computer } : {}),
      },
      data: { revokedAt: new Date(), revokedBy: by },
    }),
  );
  if (!count) return false;
  await recordSecurityEvent({ type: "device.revoked", userId, metadata: { deviceId, by } });
  const reason: UserDeviceRevokeReason | undefined = by === "session" ? "session-ended" : undefined;
  const disconnected = background
    ? devices.disconnect(deviceId, reason, { background: true })
    : devices.disconnect(deviceId, reason);
  const routingChanged = async () => {
    if (!publishSpaceChange) return;
    const spaces = await runAsSystem("find browser routes for a revoked device", () =>
      prisma.bot.findMany({
        where: { userId, browserEgress: { path: ["deviceId"], equals: deviceId } },
        select: { spaceId: true },
        distinct: ["spaceId"],
      }),
    );
    await Promise.all(spaces.map(({ spaceId }) => publishSpaceChange(spaceId, "browserRouting")));
  };
  await Promise.all([
    disconnected,
    devicesChanged(publishSpaceChange, userId),
    bestEffort("refresh browser routing after unpairing", routingChanged()),
  ]);
  return true;
}

/**
 * A computer stays paired only while the sign-in that paired it lasts, so signing out, a password
 * reset or signing out everywhere disconnects it. A password change that keeps the caller signed
 * in moves the caller's computers to the replacing session. A computer paired before sessions were
 * recorded is tied to none, so it ends only once the user has no sign-in left; its desktop app ties
 * it to its own sign-in when it next connects.
 */
export async function endUserDeviceSession(
  store: DeviceStore,
  ended: { id: string; userId: string },
  next?: { id: string },
) {
  const { prisma } = store;
  const { userId } = ended;
  const devices = await runAsSystem("end a user device session", () =>
    prisma.$transaction(async (tx) => {
      await lockOwner(tx, userId, "user-devices");
      if (next) {
        await tx.userDevice.updateMany({
          where: { userId, sessionId: ended.id, revokedAt: null },
          data: { sessionId: next.id },
        });
        return [];
      }
      const signedIn = await tx.session.findFirst({
        where: { userId, expiresAt: { gt: new Date() } },
        select: { id: true },
      });
      return tx.userDevice.findMany({
        where: {
          userId,
          revokedAt: null,
          OR: [{ sessionId: ended.id }, ...(signedIn ? [] : [{ sessionId: null }])],
        },
        select: { id: true, sessionId: true },
      });
    }),
  );
  for (const device of devices)
    await revokeDevice(store, device.id, userId, "session", {
      sessionId: device.sessionId,
      background: true,
    });
}

/**
 * Disconnects every computer the user paired, as when their last sign-in ends. One that fails
 * does not keep the others paired; the failures are reported together at the end.
 */
export async function revokeUserDevices(store: DeviceStore, userId: string) {
  const devices = await runAsSystem("find a user's devices", () =>
    store.prisma.userDevice.findMany({
      where: { userId, revokedAt: null },
      select: { id: true },
    }),
  );
  const failures: unknown[] = [];
  // Without a session to match: a computer moved to a new sign-in meanwhile goes too.
  for (const device of devices)
    await revokeDevice(store, device.id, userId, "session").catch((error: unknown) =>
      failures.push(error),
    );
  if (failures.length) throw new AggregateError(failures, "Could not disconnect every computer");
}

/** The device socket itself is upgraded by the hub before Hono sees it. */
export function mountUserDeviceRoutes(app: Hono, deps: UserDeviceRouteDeps) {
  const { prisma } = deps;
  app.use(`${USER_DEVICE_PATH}/*`, async (c, next) => {
    await next();
    c.header("cache-control", "no-store");
  });

  app.post(USER_DEVICE_PAIR_PATH, async (c) => {
    // The desktop main process sends no Origin. A JSON content type forces a CORS preflight,
    // so a cross-site page cannot pair with the user's cookie either way.
    const origin = c.req.header("origin");
    if (origin && !deps.trustedOrigin(origin)) return c.json({ error: "Forbidden" }, 403);
    if (!c.req.header("content-type")?.startsWith("application/json"))
      return c.json({ error: "Expected JSON" }, 415);
    const session = await deps.session(c.req.raw);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    const { userId, sessionId } = session;
    if (await deps.devices.releaseSignedOut(userId))
      await devicesChanged(deps.publishSpaceChange, userId);
    const body = await readBoundedBody(c.req.raw, 4096);
    if (body === null) return c.json({ error: "Request too large" }, 413);
    const input = userDevicePairRequest.safeParse(parseJson(body));
    if (!input.success) return c.json({ error: "Invalid device" }, 400);
    const token = input.data.pairingKey
      ? createHmac("sha256", deps.pairingSecret)
          .update(JSON.stringify(["user-device-pair:v1", userId, input.data.pairingKey]))
          .digest("hex")
      : createUserDeviceToken();
    const tokenHash = hashUserDeviceToken(token);
    const kind =
      input.data.platform === "android" ? PAIRED_DEVICE_KIND.mobile : PAIRED_DEVICE_KIND.computer;
    const device = await runAsSystem("pair a user device", () =>
      prisma.$transaction(async (tx) => {
        // Hold the account's pairing lock across the count and the insert, so pairings
        // that race cannot each see the limit as still open.
        await lockOwner(tx, userId, "user-devices");
        const liveSession = await tx.session.findFirst({
          where: { id: sessionId, userId, expiresAt: { gt: new Date() } },
          select: { id: true },
        });
        if (!liveSession) return { sessionMismatch: true };
        const existing = await tx.userDevice.findUnique({ where: { tokenHash } });
        if (existing) {
          if (existing.revokedAt !== null || existing.kind !== kind) return null;
          if (existing.userId !== userId || existing.sessionId !== sessionId)
            return { keyTaken: true };
          return { id: existing.id, reused: true };
        }
        const active = await tx.userDevice.count({ where: { userId, revokedAt: null, kind } });
        if (active >= USER_DEVICE_LIMIT) return null;
        return tx.userDevice.create({
          data: {
            userId,
            name: input.data.name,
            platform: input.data.platform,
            kind,
            tokenHash,
            sessionId,
          },
          select: { id: true },
        });
      }),
    );
    if (!device)
      return c.json(
        {
          error:
            kind === PAIRED_DEVICE_KIND.mobile
              ? "Remove a phone before adding another"
              : "Remove a computer before adding another",
        },
        409,
      );
    if ("sessionMismatch" in device) return c.json({ error: "Unauthorized" }, 401);
    // Computers keep the 401 installed desktops pair again on. A phone's client reads a 401 as
    // its own sign-in being rejected, so it gets a code instead.
    if ("keyTaken" in device)
      return kind === PAIRED_DEVICE_KIND.mobile
        ? c.json({ error: "Pair again", code: PAIRING_KEY_TAKEN }, 409)
        : c.json({ error: "Unauthorized" }, 401);
    if (!("reused" in device)) {
      await recordSecurityEvent({
        type: "device.paired",
        userId,
        metadata: { deviceId: device.id, platform: input.data.platform },
      });
      if (kind === PAIRED_DEVICE_KIND.mobile) await devicesChanged(deps.publishSpaceChange, userId);
    }
    return c.json({ deviceId: device.id, userId, token } satisfies UserDevicePairResponse, 201);
  });

  app.get(USER_DEVICE_PATH, async (c) => {
    const session = await deps.session(c.req.raw);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    if (await deps.devices.releaseSignedOut(session.userId))
      await devicesChanged(deps.publishSpaceChange, session.userId);
    const [devices, phones] = await Promise.all([
      deps.devices.list(session.userId),
      listPhones(prisma, session.userId),
    ]);
    return c.json({ devices, phones } satisfies UserDeviceList);
  });

  app.get(USER_DEVICE_CONNECT_PATH, (c) => c.json({ error: "Upgrade required" }, 426));

  app.get(`${BROWSER_EGRESS_BOTS_PATH}/:botId`, async (c) => {
    const device = await deps.hub.authenticate(c.req.header("authorization"));
    if (!device) return c.json({ error: "Unauthorized" }, 401);
    const session = await deps.session(c.req.raw);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    if (session.userId !== device.userId) return c.json({ error: "Forbidden" }, 403);
    const bot = await runAsSystem("identify a bot for desktop browser consent", () =>
      prisma.bot.findFirst({
        where: { id: c.req.param("botId"), ...browserEgressBotScope(device.userId) },
        select: { name: true, browserEgress: true },
      }),
    );
    if (!bot) return c.json({ error: "Not Found" }, 404);
    const setting = browserEgressApproval(bot.browserEgress);
    return c.json({
      name: bot.name,
      revision: browserConsentRevision(bot.browserEgress),
      setting: setting?.deviceId === device.id ? setting : null,
    });
  });

  app.post(`${BROWSER_EGRESS_BOTS_PATH}/:botId`, async (c) => {
    const device = await deps.hub.authenticate(c.req.header("authorization"));
    if (!device) return c.json({ error: "Unauthorized" }, 401);
    const session = await deps.session(c.req.raw);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    if (session.userId !== device.userId) return c.json({ error: "Forbidden" }, 403);
    if (!deps.browserEgressEnabled) return c.json({ error: "Browser routing requires HTTPS" }, 400);
    const body = await readBoundedBody(c.req.raw, 8_192);
    if (body === null) return c.json({ error: "Request too large" }, 413);
    const input = BrowserEgressActivation.safeParse(parseJson(body));
    if (!input.success) return c.json({ error: "Invalid browser routing approval" }, 400);
    const { hosts, ...consent } = input.data;
    const unconfirmed = Symbol();

    const spaceId = await runAsSystem("activate native desktop browser approval", async () => {
      const botId = c.req.param("botId");
      const where = { id: botId, ...browserEgressBotScope(device.userId) };
      const readBot = (db: Pick<Prisma.TransactionClient, "bot">) =>
        db.bot.findFirst({ where, select: { spaceId: true, browserEgress: true } });
      const alreadySaved = (value: Prisma.JsonValue) => {
        const approval = browserEgressApproval(value);
        return (
          approval?.deviceId === device.id &&
          approval.consent.nonce === consent.nonce &&
          approval.consent.expectedRevision === consent.expectedRevision &&
          approval.hosts.length === hosts.length &&
          approval.hosts.every((host, index) => host === hosts[index])
        );
      };
      const bot = await readBot(prisma);
      if (!bot) return null;
      const replay = alreadySaved(bot.browserEgress);
      if (!replay) {
        if (browserConsentRevision(bot.browserEgress) !== consent.expectedRevision) return false;
        const signal = deadlineSignal(3_000, c.req.raw.signal);
        const approved = await bestEffort(
          "verify native browser approval",
          withAbort(
            desktopHasBrowserApproval(
              deps.devices,
              { botId, deviceId: device.id, userId: device.userId, hosts, consent },
              signal,
            ),
            signal,
          ),
        );
        if (!approved) return unconfirmed;
      }
      return prisma.$transaction((tx) =>
        runAsSystemInTransaction(tx, "save the paired computer's browser approval", async () => {
          if (!(await lockBrowserEgressPairing(tx, device.id, device.userId))) return unconfirmed;
          const current = await readBot(tx);
          if (!current) return null;
          if (alreadySaved(current.browserEgress)) return current.spaceId;
          if (replay || browserConsentRevision(current.browserEgress) !== consent.expectedRevision)
            return false;
          if (c.req.raw.signal.aborted) return unconfirmed;
          const saved = await tx.bot.updateMany({
            where: { ...where, browserEgress: { equals: current.browserEgress ?? Prisma.AnyNull } },
            data: {
              browserEgress: { deviceId: device.id, hosts, consent, revision: randomUUID() },
            },
          });
          if (saved.count) return current.spaceId;
          const concurrent = await readBot(tx);
          return concurrent && alreadySaved(concurrent.browserEgress) ? concurrent.spaceId : false;
        }),
      );
    });
    if (spaceId === null) return c.json({ error: "Not Found" }, 404);
    if (spaceId === false) return c.json({ error: "Browser routing changed. Try again." }, 409);
    if (spaceId === unconfirmed)
      return c.json({ error: "Confirm browser routing on the paired computer." }, 403);
    await deps.publishSpaceChange?.(spaceId, "browserRouting");
    return c.body(null, 204);
  });

  app.delete(`${BROWSER_EGRESS_BOTS_PATH}/:botId`, async (c) => {
    const device = await deps.hub.authenticate(c.req.header("authorization"));
    const session = await deps.session(c.req.raw);
    if (!device || !session) return c.json({ error: "Unauthorized" }, 401);
    if (session.userId !== device.userId) return c.json({ error: "Forbidden" }, 403);
    const body = await readBoundedBody(c.req.raw, 8_192);
    if (body === null) return c.json({ error: "Request too large" }, 413);
    const proof = BrowserEgressConsentProof.safeParse(parseJson(body));
    if (!proof.success) return c.json({ error: "Invalid browser routing approval" }, 400);
    const { expectedRevision, nonce } = proof.data;
    const where = { id: c.req.param("botId"), userId: device.userId };
    const spaceId = await prisma.$transaction((tx) =>
      runAsSystemInTransaction(tx, "withdraw a pending desktop browser approval", async () => {
        // Read the setting with its row locked so an activation cannot commit between read and write.
        const [bot] = await tx.$queryRaw<
          Array<{ spaceId: string; browserEgress: Prisma.JsonValue }>
        >`
          SELECT "spaceId", "browserEgress" FROM bots
          WHERE id = ${where.id} AND "userId" = ${where.userId}
          FOR UPDATE`;
        if (!bot) return null;
        const approval = browserEgressApproval(bot.browserEgress);
        const withdrawn =
          approval?.deviceId === device.id &&
          approval.consent.expectedRevision === expectedRevision &&
          approval.consent.nonce === nonce;
        if (!withdrawn && browserConsentRevision(bot.browserEgress) !== expectedRevision)
          return null;
        await tx.bot.updateMany({
          where,
          data: {
            // Fence future saves independently of the grant that open tunnels still use.
            browserEgress:
              withdrawn || !approval
                ? { revision: randomUUID() }
                : { ...approval, activationRevision: randomUUID() },
          },
        });
        return bot.spaceId;
      }),
    );
    if (spaceId) await deps.publishSpaceChange?.(spaceId, "browserRouting");
    return c.body(null, 204);
  });

  app.post(USER_DEVICE_SESSION_PATH, async (c) => {
    const device = await deps.hub.authenticate(c.req.header("authorization"));
    const session = await deps.session(c.req.raw);
    if (!device || !session) return c.json({ error: "Unauthorized" }, 401);
    if (device.userId !== session.userId) return c.json({ error: "Forbidden" }, 403);
    const { count } = await runAsSystem("tie a user device to its sign-in", () =>
      prisma.userDevice.updateMany({
        where: {
          id: device.id,
          userId: device.userId,
          revokedAt: null,
          sessionId: null,
          kind: PAIRED_DEVICE_KIND.computer,
        },
        data: { sessionId: session.sessionId },
      }),
    );
    if (!count) return c.body(null, 204);
    // A sign-out that ran while this was tying would have missed it.
    const live = await runAsSystem("check a tied sign-in", () =>
      prisma.session.findFirst({
        where: { id: session.sessionId, expiresAt: { gt: new Date() } },
        select: { id: true },
      }),
    );
    if (!live) {
      await revokeDevice(deps, device.id, device.userId, "session", {
        sessionId: session.sessionId,
      });
      return c.json({ error: "Unauthorized" }, 401);
    }
    await recordSecurityEvent({
      type: "device.tied",
      userId: device.userId,
      metadata: { deviceId: device.id },
    });
    return c.body(null, 204);
  });

  // Registered before `:deviceId` so "self" is never read as an id.
  app.delete(`${USER_DEVICE_PATH}/self`, async (c) => {
    const device = await deps.hub.authenticate(c.req.header("authorization"));
    if (!device) return c.json({ error: "Unauthorized" }, 401);
    await revokeDevice(deps, device.id, device.userId, "device");
    return c.body(null, 204);
  });

  app.delete(`${USER_DEVICE_PATH}/:deviceId`, async (c) => {
    const session = await deps.session(c.req.raw);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    const revoked = await revokeDevice(deps, c.req.param("deviceId"), session.userId, "owner");
    return revoked ? c.body(null, 204) : c.json({ error: "Not found" }, 404);
  });

  mountUserDeviceForwardingRoutes(app, deps);
}
