import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createUserDeviceToken,
  EmailEmulator,
  FakeSandboxProvider,
  USER_DEVICE_LIMIT,
} from "@rakazo/adapters";
import { USER_DEVICE_PAIR_PATH } from "@rakazo/contracts";
import { hashToken } from "@rakazo/core/node/opaque-token";
import { runAsSystem } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sessionCookieHeader } from "../../../../packages/testkit/src/index.js";
import type { AppHandles } from "../app.js";
import { createApp } from "../app.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const webOrigin = "http://127.0.0.1:5173";

describe.skipIf(!databaseUrl)("pairing holds the per-user device limit under races", () => {
  let handles: AppHandles;
  let dataDir: string;
  const email = new EmailEmulator();
  const stamp = Date.now();
  let account = 0;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "rakazo-device-pair-limit-"));
    handles = await createApp({
      databaseUrl: databaseUrl!,
      dataDir,
      sandboxProvider: "fake",
      sandbox: new FakeSandboxProvider(),
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      signupsEnabled: "true",
      signupAllowlist: "",
      webOrigin,
      authUrl: webOrigin,
      email,
    });
  });

  afterAll(async () => {
    await handles?.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function auth(path: string, body: object, cookie = "") {
    const response = await handles.app.request(`/api/auth${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: webOrigin,
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    });
    expect(response.status, `${path}: ${await response.clone().text()}`).toBe(200);
    return response;
  }

  async function newAccount() {
    const address = `device-pair-limit-${stamp}-${++account}@example.test`;
    const password = "test-password-123";
    await auth("/sign-up/email", { email: address, password, name: "Owner" });
    const signIn = async () =>
      sessionCookieHeader(await auth("/sign-in/email", { email: address, password }));
    return { signIn };
  }

  const pairRequest = (cookie: string, name: string, pairingKey?: string) =>
    handles.app.request(USER_DEVICE_PAIR_PATH, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name, platform: "darwin", pairingKey }),
    });

  async function pair(cookie: string) {
    const response = await pairRequest(cookie, "Desktop");
    expect(response.status).toBe(201);
    return (await response.json()) as { userId: string };
  }

  it("recovers concurrent retries of the same pairing at the device limit", async () => {
    const owner = await newAccount();
    const cookie = await owner.signIn();
    for (let index = 0; index < USER_DEVICE_LIMIT - 1; index += 1) await pair(cookie);
    const token = "c".repeat(64);
    const responses = await Promise.all([
      pairRequest(cookie, "Desktop", token),
      pairRequest(cookie, "Desktop", token),
    ]);
    expect(responses.map((response) => response.status)).toEqual([201, 201]);
    const [first, second] = await Promise.all(responses.map((response) => response.json()));
    expect(second).toEqual(first);
    expect((await pairRequest(cookie, "Desktop", token)).status).toBe(201);
    expect((await pairRequest(cookie, "Another desktop")).status).toBe(409);
  });

  it("isolates the same retry key raced by different accounts", async () => {
    const first = await newAccount();
    const second = await newAccount();
    const cookies = await Promise.all([first.signIn(), second.signIn()]);
    const responses = await Promise.all(
      cookies.map((cookie) => pairRequest(cookie, "Desktop", "d".repeat(64))),
    );
    expect(responses.map((response) => response.status)).toEqual([201, 201]);
    const [a, b] = await Promise.all(responses.map((response) => response.json()));
    expect(a.token).not.toBe(b.token);
  });

  it("keeps the last computer slot when two pairings race alongside an expired mobile", async () => {
    const owner = await newAccount();
    const cookie = await owner.signIn();
    let userId = "";
    for (let index = 0; index < USER_DEVICE_LIMIT - 1; index += 1)
      userId = (await pair(cookie)).userId;

    const mobileFields = {
      id: true,
      kind: true,
      sessionId: true,
      revokedAt: true,
      revokedBy: true,
    };
    const mobileBefore = await runAsSystem("seed a mobile with an expired sign-in", () =>
      handles.prisma.$transaction(async (tx) => {
        const session = await tx.session.create({
          data: {
            id: `expired-mobile-${userId}`,
            token: createUserDeviceToken(),
            createdAt: new Date(0),
            expiresAt: new Date(2000),
            userId,
          },
        });
        return tx.userDevice.create({
          data: {
            userId,
            name: "Fixture phone",
            kind: "mobile",
            platform: "darwin",
            createdAt: new Date(1000),
            sessionId: session.id,
            tokenHash: hashToken(createUserDeviceToken()),
          },
          select: mobileFields,
        });
      }),
    );

    // Hold the account row, so both pairings count before either insert commits:
    // the insert needs a key share of that row and waits for the update lock.
    const racing: Array<Promise<Response>> = [];
    const holding = runAsSystem("hold the account row while pairings race", () =>
      handles.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM "user" WHERE id = ${userId} FOR UPDATE`;
          const [held] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
          racing.push(
            Promise.resolve(pairRequest(cookie, "Racer A")),
            Promise.resolve(pairRequest(cookie, "Racer B")),
          );
          // Count only sessions queued behind this holder, directly or behind a queued
          // pairing, in this database; poll outside the transaction so every check reads
          // fresh activity instead of the transaction's cached snapshot.
          await vi.waitFor(async () => {
            const [row] = await runAsSystem(
              "count pairings queued behind the held row",
              () =>
                handles.prisma.$queryRaw<Array<{ waiters: number }>>`
                WITH RECURSIVE queued(pid) AS (
                  SELECT pid FROM pg_stat_activity
                  WHERE datname = current_database() AND ${held!.pid}::int = ANY(pg_blocking_pids(pid))
                  UNION
                  SELECT a.pid FROM pg_stat_activity a JOIN queued q ON q.pid = ANY(pg_blocking_pids(a.pid))
                  WHERE a.datname = current_database()
                )
                SELECT count(*)::int AS waiters FROM queued`,
            );
            expect(row?.waiters).toBeGreaterThanOrEqual(2);
          });
        },
        { timeout: 20_000 },
      ),
    );

    let responses: Response[];
    try {
      await holding;
    } finally {
      responses = await Promise.all(racing);
    }
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses).toEqual([201, 409]);
    const active = await runAsSystem("count the account's paired computers", () =>
      handles.prisma.userDevice.count({ where: { userId, kind: "computer", revokedAt: null } }),
    );
    expect(active).toBe(USER_DEVICE_LIMIT);
    const mobileAfter = await runAsSystem("read the mobile after both computer pairings", () =>
      handles.prisma.userDevice.findUniqueOrThrow({
        where: { id: mobileBefore.id },
        select: mobileFields,
      }),
    );
    // The phone's sign-in ended, so it is revoked too, without taking a computer slot.
    expect(mobileAfter).toEqual({
      ...mobileBefore,
      revokedAt: expect.any(Date),
      revokedBy: "session",
    });
  });
});
