import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { holdRoutineForApp, routineWaitsForApp } from "./routine-reconnect.js";

beforeEach(() => vi.clearAllMocks());
afterEach(() => installLogger(createLogger({ service: "test", level: "off", sinks: [] })));

const SINCE = "2027-01-06T10:00:00.000Z";

function holdFixture() {
  const tx = {
    $queryRaw: async () => [{ crons: ["0 8 * * *"] }],
    routine: {
      updateManyAndReturn: async () => [{ id: "routine" }],
    },
  };
  const routine = {
    id: "routine",
    name: "Inbox digest",
    userId: "owner",
    spaceId: "space",
    botId: "bot",
    notify: true,
    reconnectApp: { connectorId: "fake", provider: "gmail", since: SINCE },
    bot: { name: "Ada" },
  };
  const enqueueIn = vi.fn(async (..._args: unknown[]) => undefined);
  const cancel = vi.fn(async (..._args: unknown[]) => undefined);
  const notifyOwner = vi.fn(async (..._args: unknown[]) => undefined);
  const publishChatAlert = vi.fn(async (..._args: unknown[]) => undefined);
  const deps = {
    prisma: {
      $transaction: (work: (client: typeof tx) => unknown) => work(tx),
      routine: { findUnique: async () => routine },
      run: {
        findFirst: async () => ({
          bot: {
            id: "bot",
            name: "Ada",
            color: "blue",
            avatarSet: "default",
            notifyOnFinish: true,
          },
          thread: { groupId: null, externalConversationId: null, memberUserId: null },
        }),
      },
    },
    events: { publishChatAlert },
    jobs: { enqueueIn, cancel },
    messagingDelivery: { notifyOwner },
  } as unknown as Parameters<typeof holdRoutineForApp>[0];
  const run = {
    routineId: "routine",
    userId: "owner",
    spaceId: "space",
    botId: "bot",
    threadId: "chat",
  };
  return { deps, run, enqueueIn, cancel, notifyOwner, publishChatAlert };
}

function at(time: string) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(time));
}
const realTime = () => vi.useRealTimers();

it("tells the owner about a new hold by push and in their linked chat app", async () => {
  at(SINCE);
  try {
    const { deps, run, enqueueIn, cancel, notifyOwner, publishChatAlert } = holdFixture();
    await holdRoutineForApp(deps, run, { connectorId: "fake", slug: "gmail", name: "Gmail" });
    // The alert is recorded with the hold, so a delivery that fails is tried again later.
    expect(enqueueIn).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({
        name: "routine.hold-alert",
        payload: { routineId: "routine", appName: "Gmail", threadId: "chat", since: SINCE },
        availableAt: new Date(Date.parse(SINCE) + 60_000),
      }),
    );
    // Only this hold's backup is cancelled, so a newer hold of the routine keeps its own.
    expect(cancel).toHaveBeenCalledExactlyOnceWith(`routine.hold-alert:routine:${SINCE}`);
    expect(publishChatAlert).toHaveBeenCalledExactlyOnceWith(
      "owner",
      expect.objectContaining({
        spaceId: "space",
        kind: "help",
        title: "Ada needs you to reconnect Gmail",
        body: "The Inbox digest routine is on hold until you sign in again.",
        botId: "bot",
        threadId: "chat",
      }),
    );
    const [note] = notifyOwner.mock.calls[0] as [
      { botId: string; userId: string; idempotencyKey: string; text: (url?: string) => string },
    ];
    expect(note).toMatchObject({ botId: "bot", userId: "owner" });
    expect(note.idempotencyKey).toBe(`routine-hold:routine:${SINCE}`);
    expect(note.text("https://app.test/app/bot")).toBe(
      "Gmail needs you to sign in again, so the Inbox digest routine is on hold. Reconnect Gmail in the app: https://app.test/app/bot",
    );
    expect(note.text(undefined)).toBe(
      "Gmail needs you to sign in again, so the Inbox digest routine is on hold. Reconnect Gmail in the app.",
    );
  } finally {
    realTime();
  }
});

it("keeps the recorded alert for a retry when telling the owner fails", async () => {
  at(SINCE);
  try {
    const { deps, run, enqueueIn, cancel, notifyOwner } = holdFixture();
    notifyOwner.mockRejectedValueOnce(new Error("provider down"));
    await holdRoutineForApp(deps, run, { connectorId: "fake", slug: "gmail", name: "Gmail" });
    expect(enqueueIn).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
  } finally {
    realTime();
  }
});

it("logs a sign-in check that could not run, so an outage is not read as an expiry", async () => {
  const sink = createTestSink();
  installLogger(createLogger({ service: "test", sinks: [sink] }));
  const deps = {
    prisma: {
      space: { findUnique: async () => null, findFirst: async () => null },
      spacePolicy: { findUnique: async () => null },
      connection: {
        findMany: async () => [
          {
            id: "connection-1",
            connectorId: "fake",
            organizationId: null,
            provider: "gmail",
            providerRef: "ca_1",
            displayName: "Gmail",
            status: "connected",
          },
        ],
      },
    },
    connectors: {
      managedProviders: () => [
        {
          describe: () => ({ id: "fake" }),
          catalog: async () => [
            { connectorId: "fake", slug: "gmail", name: "Gmail", logo: null, connected: true },
          ],
          needsReconnect: async () => {
            throw new Error("provider down");
          },
        },
      ],
    },
  } as unknown as Parameters<typeof routineWaitsForApp>[0];
  const routine = {
    id: "routine",
    spaceId: "space",
    userId: "owner",
    botId: "bot",
    reconnectApp: { connectorId: "fake", provider: "gmail", since: SINCE },
  };
  expect(await routineWaitsForApp(deps, routine)).toBe(true);
  expect(
    sink.events.find((entry) => entry.message === "routine.reconnect_unchecked"),
  ).toMatchObject({ level: "warn", "routine.id": "routine" });
});

it("stays on hold when the stored hold cannot be read", async () => {
  // A value that no longer matches its schema cannot name the app, so running would use a
  // sign-in nobody checked. It is reported and the routine keeps waiting.
  expect(
    await routineWaitsForApp({} as Parameters<typeof routineWaitsForApp>[0], {
      id: "routine",
      spaceId: "space",
      userId: "owner",
      botId: "bot",
      reconnectApp: { app: 1 },
    }),
  ).toBe(true);
});
