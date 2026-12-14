import type { PrismaClient } from "@autobots/db";
import { expect, it, vi } from "vitest";
import { loadRunOrigin } from "./run-origin.js";

it.each([false, true])(
  "only retains cancelled parent provenance for a typed answer (%s)",
  async (typedAnswer) => {
    const origin = {
      id: "parent",
      status: "cancelled",
      trigger: "user",
      threadId: "chat",
      sourceMessage: { id: "request" },
    };
    const prisma = {
      run: { findFirst: vi.fn(async () => origin) },
      message: {
        findMany: vi.fn(async () => [
          {
            id: "question",
            blocks: [
              {
                kind: "ask",
                status: "answered",
                ...(typedAnswer ? { answerMessageId: "typed-answer" } : { answer: "deny" }),
              },
            ],
          },
        ]),
      },
    } as unknown as PrismaClient;
    const result = await loadRunOrigin(prisma, {
      id: "helper",
      trigger: "helper",
      delegatedFromRunId: "parent",
      botId: "bot",
      spaceId: "space",
      userId: "user",
    });
    expect(result).toEqual(typedAnswer ? origin : null);
  },
);

it.each(["helper", "helper_result"] as const)(
  "retains card-answered user origin without sourceMessage for %s",
  async (trigger) => {
    const parent = {
      id: "parent",
      status: "completed",
      trigger: "user",
      threadId: "chat",
      sourceMessage: null,
    };
    const helper = {
      id: "helper-run",
      status: "completed",
      trigger: "helper",
      delegatedFromRunId: "parent",
      threadId: "chat",
      sourceMessage: null,
    };
    const prisma = {
      run: {
        findFirst: vi.fn(async ({ where: { id } }) => (id === "helper-run" ? helper : parent)),
      },
      message: {
        findMany: vi.fn(async () => [
          {
            id: "greeting-question",
            blocks: [
              {
                kind: "ask",
                text: "What would you like help with?",
                status: "answered",
                answer: "Build a website",
              },
            ],
          },
        ]),
      },
    } as unknown as PrismaClient;

    const result = await loadRunOrigin(prisma, {
      id: "delegated",
      trigger,
      delegatedFromRunId: trigger === "helper" ? "parent" : "helper-run",
      botId: "bot",
      spaceId: "space",
      userId: "user",
    });
    expect(result).toEqual(parent);
  },
);

it.each([
  { label: "no ask block", blocks: [] },
  {
    label: "approval card",
    blocks: [{ kind: "ask", status: "answered", answer: "allow", approvalEffectId: "eff-1" }],
  },
  {
    label: "settings update card",
    blocks: [
      { kind: "ask", status: "answered", settingsUpdate: { botId: "bot", label: "Updated" } },
    ],
  },
  {
    label: "secret card",
    blocks: [{ kind: "ask", status: "answered", answer: "secret-val", input: "secret" }],
  },
  {
    label: "dismissed card",
    blocks: [{ kind: "ask", status: "answered", answer: "skip", dismissed: true }],
  },
  {
    label: "blank answer card",
    blocks: [{ kind: "ask", status: "answered", answer: "   " }],
  },
])("rejects user origin without sourceMessage when reply only has $label", async ({ blocks }) => {
  const origin = {
    id: "parent",
    status: "completed",
    trigger: "user",
    threadId: "chat",
    sourceMessage: null,
  };
  const prisma = {
    run: { findFirst: vi.fn(async () => origin) },
    message: { findMany: vi.fn(async () => [{ id: "reply", blocks }]) },
  } as unknown as PrismaClient;

  const result = await loadRunOrigin(prisma, {
    id: "helper",
    trigger: "helper",
    delegatedFromRunId: "parent",
    botId: "bot",
    spaceId: "space",
    userId: "user",
  });
  expect(result).toBeNull();
});

it.each(["follow_up", "messaging"] as const)(
  "rejects %s origin without sourceMessage even when a question card was answered",
  async (trigger) => {
    const origin = {
      id: "parent",
      status: "completed",
      trigger,
      threadId: "chat",
      sourceMessage: null,
    };
    const prisma = {
      run: { findFirst: vi.fn(async () => origin) },
      message: {
        findMany: vi.fn(async () => [
          {
            id: "question",
            blocks: [{ kind: "ask", status: "answered", answer: "yes" }],
          },
        ]),
      },
    } as unknown as PrismaClient;

    const result = await loadRunOrigin(prisma, {
      id: "helper",
      trigger: "helper",
      delegatedFromRunId: "parent",
      botId: "bot",
      spaceId: "space",
      userId: "user",
    });
    expect(result).toBeNull();
  },
);

it("rejects cancelled card-answered user origin without sourceMessage when not retired by a typed answer", async () => {
  const origin = {
    id: "parent",
    status: "cancelled",
    trigger: "user",
    threadId: "chat",
    sourceMessage: null,
  };
  const prisma = {
    run: { findFirst: vi.fn(async () => origin) },
    message: {
      findMany: vi.fn(async () => [
        {
          id: "question",
          blocks: [{ kind: "ask", status: "answered", answer: "Build a website" }],
        },
      ]),
    },
  } as unknown as PrismaClient;

  const result = await loadRunOrigin(prisma, {
    id: "helper",
    trigger: "helper",
    delegatedFromRunId: "parent",
    botId: "bot",
    spaceId: "space",
    userId: "user",
  });
  expect(result).toBeNull();
});
