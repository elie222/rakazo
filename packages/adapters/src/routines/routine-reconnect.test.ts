import { expect, it, vi } from "vitest";
import { holdRoutineForApp } from "./routine-reconnect.js";

const notifyRun = vi.fn(async (..._args: unknown[]) => undefined);
vi.mock("../runs/lifecycle/run-notifications.js", () => ({
  notifyRun: (...args: unknown[]) => notifyRun(...args),
}));

it("tells the owner about a new hold by push and in their linked chat app", async () => {
  const tx = {
    $queryRaw: async () => [{ crons: ["0 8 * * *"] }],
    routine: {
      updateManyAndReturn: async () => [
        {
          name: "Inbox digest",
          bot: { name: "Ada" },
          updatedAt: new Date("2027-01-06T10:00:00.000Z"),
        },
      ],
    },
  };
  const notifyOwner = vi.fn(async (..._args: unknown[]) => undefined);
  const deps = {
    prisma: { $transaction: (work: (client: typeof tx) => unknown) => work(tx) },
    messagingDelivery: { notifyOwner },
  } as unknown as Parameters<typeof holdRoutineForApp>[0];
  const run = {
    routineId: "routine",
    userId: "owner",
    spaceId: "space",
    botId: "bot",
    threadId: "chat",
  };
  await holdRoutineForApp(deps, run, { connectorId: "fake", slug: "gmail", name: "Gmail" });
  expect(notifyRun).toHaveBeenCalledExactlyOnceWith(
    deps,
    expect.objectContaining({ userId: "owner", threadId: "chat", routineId: "routine" }),
    {
      kind: "help",
      title: "Ada needs you to reconnect Gmail",
      body: "The Inbox digest routine is on hold until you sign in again.",
      botId: "bot",
      threadId: "chat",
    },
  );
  const [note] = notifyOwner.mock.calls[0] as [
    { botId: string; userId: string; idempotencyKey: string; text: (url?: string) => string },
  ];
  expect(note).toMatchObject({ botId: "bot", userId: "owner" });
  expect(note.idempotencyKey).toBe("routine-hold:routine:2027-01-06T10:00:00.000Z");
  expect(note.text("https://app.test/app/bot")).toBe(
    "Gmail needs you to sign in again, so the Inbox digest routine is on hold. Reconnect Gmail in the app: https://app.test/app/bot",
  );
  expect(note.text(undefined)).toBe(
    "Gmail needs you to sign in again, so the Inbox digest routine is on hold. Reconnect Gmail in the app.",
  );
});
