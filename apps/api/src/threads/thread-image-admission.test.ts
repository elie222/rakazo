import type { Actor, MessageBlock } from "@rakazo/contracts";
import { MODEL_IMAGE_INPUT_UNKNOWN } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { assertThreadImageInput } from "./thread-image-admission.js";
import type { ThreadTarget } from "./thread-target.js";
import { sendThreadMessage } from "./thread-target.js";

// Exercise the shared production send entrypoint with an owned stored image.
// No model transport or credential material is needed to reject known text-only input.
function fixture(group = false) {
  const model = { modelProvider: "openrouter", modelId: "deepseek/deepseek-v4-pro" };
  const tx = {
    space: { findUnique: vi.fn(async () => null) },
    spaceMember: { findUnique: vi.fn(async () => null) },
    user: { findMany: vi.fn().mockResolvedValue([]) },
    secret: { findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "synthetic" }) },
    $executeRaw: vi.fn(async () => 0),
    $queryRaw: vi.fn().mockResolvedValue([{ id: "group-1" }]),
    chatGroup: {
      findFirst: vi.fn().mockResolvedValue({
        members: [
          { bot: { id: "bot-1", name: "First", color: "blue" } },
          { bot: { id: "bot-2", name: "Second", color: "blue" } },
        ],
      }),
    },
    thread: {
      update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
        data.nextMessageSeq ? { nextMessageSeq: 1 } : { nextEventSeq: 1 },
      ),
    },
    artifact: {
      findMany: vi
        .fn()
        .mockResolvedValue([
          { id: "image-1", name: "picture.png", mimeType: "image/png", size: 4 },
        ]),
    },
    bot: { findFirst: vi.fn().mockResolvedValue({ id: "bot-1", ...model }) },
    userModelPreference: { findFirst: vi.fn().mockResolvedValue(null) },
    userModelRoleChoice: { findMany: vi.fn().mockResolvedValue([]) },
    spaceSettingOverride: { findUnique: vi.fn().mockResolvedValue(null) },
    userModelCredential: {
      findFirst: vi.fn().mockResolvedValue({
        id: "credential-1",
        provider: "openrouter",
        secretId: "secret-1",
        supportsImages: false,
      }),
    },
    deploymentSettings: {
      findUnique: vi.fn().mockResolvedValue({
        defaultModelProvider: model.modelProvider,
        defaultModelId: model.modelId,
      }),
    },
    message: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: "message-1", seq: 1 }),
      update: vi.fn(),
    },
    run: {
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue({ status: "queued", startedAt: null }),
      create: vi.fn().mockResolvedValue({ id: "run-1", taskId: "task-1", status: "queued" }),
    },
    task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
    steeringMessage: { create: vi.fn(), findFirst: vi.fn().mockResolvedValue(null) },
    event: {
      create: vi.fn().mockResolvedValue({ seq: 1 }),
      findFirst: vi.fn().mockResolvedValue({ seq: 1, payload: {} }),
    },
  };
  const prisma = {
    ...tx,
    $transaction: vi.fn(async (work: (client: typeof tx) => unknown) => work(tx)),
  } as unknown as PrismaClient;
  const notify = vi.fn().mockResolvedValue(undefined);
  const enqueue = vi.fn().mockResolvedValue(undefined);
  const releaseTakeover = vi.fn().mockResolvedValue(undefined);
  const send = (
    imageAdmission?: Parameters<typeof sendThreadMessage>[0]["imageAdmission"],
    imageHandling: "confirm" | "file" | null = "confirm",
    extra?: Partial<Parameters<typeof sendThreadMessage>[3]>,
  ) =>
    sendThreadMessage(
      {
        prisma,
        sandbox: {} as never,
        events: { notify } as never,
        jobs: { enqueue } as never,
        imageAdmission,
      },
      { userId: "user-1", spaceId: "space-1" } as Actor,
      (group
        ? { kind: "group", groupId: "group-1", threadId: "thread-1" }
        : {
            kind: "bot",
            botId: "bot-1",
            threadId: "thread-1",
            bot: { id: "bot-1", ...model, computer: null },
          }) as ThreadTarget,
      {
        text: "Read this picture",
        artifactIds: ["image-1"],
        clientNonce: "image-send-1",
        imageHandling: imageHandling ?? undefined,
        mentions: group ? ["bot-1", "bot-2"] : undefined,
        ...extra,
      } as Parameters<typeof sendThreadMessage>[3],
      releaseTakeover,
    );
  return { tx, send, notify, enqueue, releaseTakeover };
}

describe("current image send admission", () => {
  it("preserves legacy clients that omit image handling", async () => {
    const { tx, send } = fixture();
    await expect(send(undefined, null)).resolves.toMatchObject({ runId: "run-1" });
    expect(tx.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          blocks: expect.arrayContaining([
            { kind: "image", artifactId: "image-1", name: "picture.png", mimeType: "image/png" },
          ]),
        }),
      }),
    );
  });
  it("accepts explicit file intent without losing the image artifact", async () => {
    const { tx, send } = fixture();
    await expect(send(undefined, "file")).resolves.toMatchObject({ runId: "run-1" });
    expect(tx.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          blocks: expect.arrayContaining([
            {
              kind: "file",
              artifactId: "image-1",
              name: "picture.png",
              mimeType: "image/png",
              size: 4,
            },
          ]),
        }),
      }),
    );
  });

  it.each([false, true])("honors scoped custom image configuration (%s)", async (images) => {
    const { tx, send } = fixture();
    tx.bot.findFirst.mockResolvedValue({
      id: "bot-1",
      modelProvider: "openai-compatible",
      modelId: "custom-model",
    });
    tx.userModelCredential.findFirst.mockResolvedValue({
      id: "credential-1",
      provider: "openai-compatible",
      secretId: "secret-1",
      supportsImages: false,
    });
    const configuration = {
      deployment: null,
      secrets: {
        load: vi.fn(async () =>
          JSON.stringify({
            kind: "openai_compatible",
            baseUrl: "https://model.example.test/v1",
            enabledModelIds: ["custom-model"],
            models: { "custom-model": { images } },
          }),
        ),
      },
    };
    if (images) await expect(send(configuration)).resolves.toMatchObject({ runId: "run-1" });
    else
      await expect(send(configuration)).rejects.toMatchObject({
        code: "CONFLICT",
        message: "This model cannot read images. Choose a model that supports images.",
      });
  });

  it.each([true, false])(
    "uses the Codex account catalog for a live-only model's image input (%s)",
    async (supportsImages) => {
      const { tx, send } = fixture();
      tx.bot.findFirst.mockResolvedValue({
        id: "bot-1",
        modelProvider: "openai-codex",
        modelId: "gpt-6.1-terra",
      });
      tx.userModelCredential.findFirst.mockResolvedValue({
        id: "credential-1",
        provider: "openai-codex",
        secretId: "secret-1",
        defaultModel: "gpt-6.1-terra",
      });
      const configuration = {
        deployment: null,
        secrets: {
          load: vi.fn(async () =>
            JSON.stringify({
              type: "oauth",
              access: "access-token",
              refresh: "refresh-token",
              expires: Date.now() + 3_600_000,
              accountId: "acct-live",
            }),
          ),
        },
        codexCatalog: {
          read: vi.fn(async () => [
            {
              slug: "gpt-6.1-terra",
              reasoningEfforts: [],
              supportsImages,
              supportsFastTier: false,
            },
          ]),
        },
      };
      if (supportsImages) {
        await expect(send(configuration)).resolves.toMatchObject({ runId: "run-1" });
      } else {
        await expect(send(configuration)).rejects.toMatchObject({
          code: "CONFLICT",
          message: "This model cannot read images. Choose a model that supports images.",
        });
      }
      expect(configuration.codexCatalog.read).toHaveBeenCalledWith(
        "user-1",
        expect.objectContaining({ accountId: "acct-live" }),
        { waitMs: 0 },
      );
    },
  );

  it("never probes a connection the allowlist refuses", async () => {
    vi.stubEnv("RAKAZO_MODEL_PROVIDER_ALLOWLIST", "openrouter");
    try {
      const { tx, send } = fixture();
      tx.bot.findFirst.mockResolvedValue({
        id: "bot-1",
        modelProvider: "openai-codex",
        modelId: "gpt-6.1-terra",
      });
      tx.userModelCredential.findFirst.mockResolvedValue({
        id: "credential-1",
        provider: "openai-codex",
        secretId: "secret-1",
        defaultModel: "gpt-6.1-terra",
      });
      const configuration = {
        deployment: null,
        secrets: { load: vi.fn() },
        codexCatalog: { read: vi.fn() },
      };
      await expect(send(configuration)).resolves.toMatchObject({ runId: "run-1" });
      expect(configuration.codexCatalog.read).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps a bundled Codex model's images when the account omits input modalities", async () => {
    const { tx, send } = fixture();
    tx.bot.findFirst.mockResolvedValue({
      id: "bot-1",
      modelProvider: "openai-codex",
      modelId: "gpt-6.1-sol",
    });
    tx.userModelCredential.findFirst.mockResolvedValue({
      id: "credential-1",
      provider: "openai-codex",
      secretId: "secret-1",
      defaultModel: "gpt-6.1-sol",
    });
    const read = vi.fn(async () => [
      {
        slug: "gpt-6.1-sol",
        reasoningEfforts: [],
        supportsFastTier: false,
      },
    ]);
    await expect(
      send({
        deployment: null,
        secrets: {
          load: vi.fn(async () =>
            JSON.stringify({
              type: "oauth",
              access: "access-token",
              refresh: "refresh-token",
              expires: Date.now() + 3_600_000,
              accountId: "acct-live",
            }),
          ),
        },
        codexCatalog: { read },
      }),
    ).resolves.toMatchObject({ runId: "run-1" });
    expect(read).toHaveBeenCalledWith(
      "user-1",
      expect.objectContaining({ accountId: "acct-live" }),
      { waitMs: 0 },
    );
  });

  it("lets a custom model that never set image input read images", async () => {
    const { tx, send } = fixture();
    tx.bot.findFirst.mockResolvedValue({
      id: "bot-1",
      modelProvider: "openai-compatible",
      modelId: "custom-model",
    });
    tx.userModelCredential.findFirst.mockResolvedValue({
      id: "credential-1",
      provider: "openai-compatible",
      secretId: "secret-1",
      supportsImages: false,
    });
    const configuration = {
      deployment: null,
      secrets: {
        load: vi.fn(async () =>
          JSON.stringify({
            kind: "openai_compatible",
            baseUrl: "https://model.example.test/v1",
            enabledModelIds: ["custom-model"],
          }),
        ),
      },
    };
    await expect(send(configuration)).resolves.toMatchObject({ runId: "run-1" });
  });

  it("follows a listed-only model's own image setting, but never over the catalog", async () => {
    const { tx, send } = fixture();
    const settingsFor = (modelId: string, images: boolean) => ({
      deployment: null,
      secrets: {
        load: vi.fn(async () =>
          JSON.stringify({
            kind: "api_key",
            key: "sk-synthetic",
            models: { [modelId]: { images } },
          }),
        ),
      },
    });
    tx.bot.findFirst.mockResolvedValue({
      id: "bot-1",
      modelProvider: "openrouter",
      modelId: "fixture/future-model",
    });
    await expect(send(settingsFor("fixture/future-model", true))).resolves.toMatchObject({
      runId: "run-1",
    });
    await expect(send(settingsFor("fixture/future-model", false))).rejects.toMatchObject({
      code: "CONFLICT",
      message: "This model cannot read images. Choose a model that supports images.",
    });
    tx.bot.findFirst.mockResolvedValue({
      id: "bot-1",
      modelProvider: "openrouter",
      modelId: "deepseek/deepseek-v4-pro",
    });
    await expect(send(settingsFor("deepseek/deepseek-v4-pro", true))).rejects.toMatchObject({
      code: "CONFLICT",
      message: "This model cannot read images. Choose a model that supports images.",
    });
  });

  it("does not require image support for document attachments", async () => {
    const { tx, send } = fixture();
    tx.artifact.findMany.mockResolvedValue([
      { id: "image-1", name: "notes.txt", mimeType: "text/plain", size: 4 },
    ]);
    await expect(send()).resolves.toMatchObject({ runId: "run-1" });
    expect(tx.bot.findFirst).not.toHaveBeenCalled();
  });

  it("rejects a mixed-capability group atomically", async () => {
    const { tx, send, enqueue } = fixture(true);
    tx.bot.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) => ({
      id: where.id,
      modelProvider: "openrouter",
      modelId: where.id === "bot-1" ? "openai/gpt-4o" : "deepseek/deepseek-v4-pro",
    }));
    await expect(send()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(tx.bot.findFirst).toHaveBeenCalledTimes(2);
    expect(tx.message.create).not.toHaveBeenCalled();
    expect(tx.task.create).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("replays an accepted nonce before validating attachments or current capabilities", async () => {
    const { tx, send } = fixture();
    tx.message.findUnique.mockResolvedValue({
      id: "accepted",
      authorUserId: "user-1",
      seq: 7,
      sourceRuns: [{ id: "accepted-run", taskId: "accepted-task", status: "done" }],
    } as never);
    await expect(send()).resolves.toMatchObject({ seq: 7, runId: "accepted-run" });
    expect(tx.artifact.findMany).not.toHaveBeenCalled();
    expect(tx.bot.findFirst).not.toHaveBeenCalled();
    expect(tx.message.create).not.toHaveBeenCalled();
  });

  it("uses a running text-only model even after the bot changes to vision", async () => {
    const { tx, send } = fixture();
    tx.bot.findFirst.mockResolvedValue({
      id: "bot-1",
      modelProvider: "openrouter",
      modelId: "openai/gpt-4o",
    });
    tx.run.findMany.mockResolvedValue([
      {
        id: "active",
        taskId: "task-active",
        status: "running",
        trigger: "user",
        userId: "user-1",
        modelProvider: "openrouter",
        modelId: "deepseek/deepseek-v4-pro",
        modelPinned: false,
      },
    ] as never);
    await expect(send()).rejects.toMatchObject({ code: "CONFLICT", status: 409 });
    expect(tx.message.create).not.toHaveBeenCalled();
  });

  it("matches a legacy image default with surrounding whitespace like the executor", async () => {
    const { tx, send } = fixture();
    const stored = " custom-model ";
    tx.bot.findFirst.mockResolvedValue({
      id: "bot-1",
      modelProvider: "openai-compatible",
      modelId: stored,
    });
    tx.userModelPreference.findFirst.mockResolvedValue({
      id: "preference-1",
      modelId: stored,
      isDefault: true,
      thinkingLevel: null,
      updatedAt: new Date(0),
      credential: {
        id: "credential-1",
        userId: "user-1",
        provider: "openai-compatible",
        label: "Custom",
        secretId: "secret-1",
        createdAt: new Date(0),
        updatedAt: new Date(0),
      },
    } as never);
    tx.userModelCredential.findFirst.mockResolvedValue({
      id: "credential-1",
      provider: "openai-compatible",
      secretId: "secret-1",
      supportsImages: true,
    });
    // A running turn compares its stored model id directly with the saved default.
    tx.run.findMany.mockResolvedValue([
      {
        id: "active",
        taskId: "task-active",
        status: "running",
        trigger: "user",
        modelProvider: "openai-compatible",
        modelId: stored,
        modelPinned: false,
      },
    ] as never);
    const configuration = {
      deployment: null,
      secrets: {
        load: vi.fn(async () =>
          JSON.stringify({
            kind: "openai_compatible",
            baseUrl: "https://model.example.test/v1",
            enabledModelIds: ["custom-model"],
          }),
        ),
      },
    };
    await send(configuration);
    expect(tx.message.create).toHaveBeenCalled();
  });

  it("uses a pinned waiting run rather than a vision bot setting", async () => {
    const { tx, send } = fixture();
    tx.message.findMany = vi
      .fn()
      .mockResolvedValue([
        { id: "ask-1", blocks: [{ kind: "ask", text: "Question", status: "pending" }] },
      ]);
    tx.message.findFirst.mockResolvedValue({ id: "ask-1", role: "bot", blocks: [] } as never);
    tx.bot.findFirst.mockResolvedValue({
      id: "bot-1",
      modelProvider: "openrouter",
      modelId: "openai/gpt-4o",
    });
    tx.run.findMany.mockResolvedValue([
      {
        id: "waiting",
        taskId: "task-waiting",
        status: "waiting_input",
        trigger: "routine",
        userId: "user-1",
        modelProvider: "openrouter",
        modelId: "deepseek/deepseek-v4-pro",
        modelPinned: true,
      },
    ] as never);
    await expect(send()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(tx.message.create).not.toHaveBeenCalled();
  });

  it("uses a quoted waiting question's pinned run although newer messages follow it", async () => {
    const { tx, send } = fixture();
    const question = { kind: "ask", text: "Question", status: "pending" };
    tx.message.findMany = vi.fn().mockResolvedValue([{ id: "ask-1", blocks: [question] }]);
    tx.message.findFirst.mockImplementation((async ({ where }: { where: { id?: string } }) =>
      where.id === "ask-1"
        ? { id: "ask-1", role: "bot", botId: "bot-1", runId: "waiting", blocks: [question] }
        : {
            id: "newer",
            seq: 9,
            role: "user",
            runId: null,
            blocks: [{ kind: "text", text: "Something else" }],
          }) as never);
    tx.bot.findFirst.mockResolvedValue({
      id: "bot-1",
      modelProvider: "openrouter",
      modelId: "openai/gpt-4o",
    });
    tx.run.findMany.mockResolvedValue([
      {
        id: "waiting",
        taskId: "task-waiting",
        status: "waiting_input",
        trigger: "routine",
        userId: "user-1",
        modelProvider: "openrouter",
        modelId: "deepseek/deepseek-v4-pro",
        modelPinned: true,
      },
    ] as never);
    // The quote makes the text answer the question, so its text-only run decides admission.
    await expect(send(undefined, "confirm", { replyToMessageId: "ask-1" })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(tx.message.create).not.toHaveBeenCalled();
  });

  it("does not use a waiting question's pinned run when the send quotes another message", async () => {
    const question = { kind: "ask", text: "Question", status: "pending" };
    const { tx, send } = fixture();
    tx.message.findMany = vi.fn().mockResolvedValue([{ id: "ask-1", blocks: [question] }]);
    const findMessage = async ({ where }: { where: { id?: string; seq?: { lt: number } } }) =>
      where.id
        ? {
            id: where.id,
            role: "bot",
            botId: "bot-1",
            runId: "run-done",
            blocks: [{ kind: "text", text: "Earlier reply" }],
          }
        : where.seq
          ? { id: "ask-1", seq: 4, role: "bot", runId: "waiting", blocks: [question] }
          : {
              id: "ask-other",
              seq: 9,
              role: "bot",
              runId: "run-other",
              blocks: [{ kind: "ask", text: "Other question", status: "pending" }],
            };
    tx.message.findFirst.mockImplementation(findMessage as never);
    // Only a card waiting on another member follows the question. An unquoted message passes
    // over it to answer the question; a quote of another message does not, so a new turn starts.
    tx.run.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === "run-other" ? { id: "run-other" } : null,
    );
    tx.bot.findFirst.mockResolvedValue({
      id: "bot-1",
      modelProvider: "openrouter",
      modelId: "openai/gpt-4o",
    });
    tx.run.findMany.mockResolvedValueOnce([
      {
        id: "waiting",
        taskId: "task-waiting",
        status: "waiting_input",
        trigger: "routine",
        userId: "user-1",
        modelProvider: "openrouter",
        modelId: "deepseek/deepseek-v4-pro",
        modelPinned: true,
      },
    ] as never);
    await expect(
      send(undefined, "confirm", { replyToMessageId: "reply-earlier" }),
    ).resolves.toMatchObject({ runId: "run-1" });
  });

  it("does not use an obsolete waiting pin when the actual send starts a new turn", async () => {
    const { tx, send } = fixture();
    tx.bot.findFirst.mockResolvedValue({
      id: "bot-1",
      modelProvider: "openrouter",
      modelId: "openai/gpt-4o",
    });
    tx.run.findMany
      .mockResolvedValueOnce([
        {
          id: "obsolete",
          taskId: "obsolete-task",
          status: "waiting_input",
          userId: "user-1",
          trigger: "routine",
          modelProvider: "openrouter",
          modelId: "deepseek/deepseek-v4-pro",
          modelPinned: true,
        },
      ] as never)
      .mockResolvedValue([]);
    tx.run.findFirst = vi.fn().mockResolvedValue(null);
    await expect(send()).resolves.toMatchObject({ runId: "run-1" });
  });
  it("offers honest configuration confirmation for an unknown effective text-only transport", async () => {
    const { tx, send } = fixture();
    tx.bot.findFirst.mockResolvedValue({
      id: "bot-1",
      modelProvider: "openrouter",
      modelId: "fixture/future-model",
    });
    await expect(send()).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Image input is not configured for this model.",
    });
  });
  it("follows the member's main model when the bot has none", async () => {
    const { tx, send } = fixture();
    tx.bot.findFirst.mockResolvedValue({ id: "bot-1", modelProvider: null, modelId: null });
    // The deployment default can see images; the main model chosen by the member cannot.
    tx.deploymentSettings.findUnique.mockResolvedValue({
      defaultModelProvider: "openrouter",
      defaultModelId: "openai/gpt-4o",
    });
    tx.userModelRoleChoice.findMany.mockResolvedValue([
      {
        position: 0,
        provider: "openrouter",
        modelId: "deepseek/deepseek-v4-pro",
        thinkingLevel: null,
      },
    ]);
    await expect(send()).rejects.toMatchObject({ code: "CONFLICT", status: 409 });
    expect(tx.message.create).not.toHaveBeenCalled();
  });

  it("rejects a known text-only effective model before persisting or waking work", async () => {
    const { tx, send, notify, enqueue, releaseTakeover } = fixture();
    await expect(send()).rejects.toMatchObject({ code: "CONFLICT", status: 409 });
    expect(tx.message.create).not.toHaveBeenCalled();
    expect(tx.thread.update).not.toHaveBeenCalled();
    expect(tx.task.create).not.toHaveBeenCalled();
    expect(tx.run.create).not.toHaveBeenCalled();
    expect(tx.steeringMessage.create).not.toHaveBeenCalled();
    expect(tx.event.create).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(releaseTakeover).not.toHaveBeenCalled();
  });

  it("ignores a skipped waiting run during image admission when replying to an answered card", async () => {
    const answeredCard = {
      id: "ask-answered",
      role: "bot",
      botId: "bot-1",
      authorUserId: null,
      runId: "run-done",
      blocks: [{ kind: "ask", text: "Old?", status: "answered", answer: "Yes" }],
    };
    const waitingAsk = {
      id: "ask-waiting",
      role: "bot",
      botId: "bot-1",
      runId: "run-waiting",
      blocks: [{ kind: "ask", text: "Other?", status: "pending" }],
    };

    // Vision bot with text-only skipped waiting run: image is accepted for the new turn.
    const vision = fixture();
    vision.tx.bot.findFirst.mockResolvedValue({
      id: "bot-1",
      modelProvider: "openrouter",
      modelId: "openai/gpt-4o",
    });
    vision.tx.message.findFirst = vi.fn(async ({ where }: { where: { id?: string } }) =>
      where.id === "ask-answered" ? answeredCard : waitingAsk,
    ) as never;
    vision.tx.message.findMany = vi.fn().mockResolvedValue([waitingAsk]) as never;
    vision.tx.run.findMany
      .mockResolvedValueOnce([
        {
          id: "run-waiting",
          taskId: "task-waiting",
          status: "waiting_input",
          userId: "user-1",
          trigger: "user",
          modelProvider: "openrouter",
          modelId: "deepseek/deepseek-v4-pro",
          modelPinned: true,
        },
      ] as never)
      .mockResolvedValue([]);
    await expect(
      vision.send(undefined, "confirm", { replyToMessageId: "ask-answered" }),
    ).resolves.toMatchObject({ runId: "run-1" });

    // Text-only bot with vision skipped waiting run: image is rejected for the new turn.
    const textOnly = fixture();
    textOnly.tx.message.findFirst = vi.fn(async ({ where }: { where: { id?: string } }) =>
      where.id === "ask-answered" ? answeredCard : waitingAsk,
    ) as never;
    textOnly.tx.message.findMany = vi.fn().mockResolvedValue([waitingAsk]) as never;
    textOnly.tx.run.findMany
      .mockResolvedValueOnce([
        {
          id: "run-waiting",
          taskId: "task-waiting",
          status: "waiting_input",
          userId: "user-1",
          trigger: "user",
          modelProvider: "openrouter",
          modelId: "openai/gpt-4o",
          modelPinned: true,
        },
      ] as never)
      .mockResolvedValue([]);
    await expect(
      textOnly.send(undefined, "confirm", { replyToMessageId: "ask-answered" }),
    ).rejects.toMatchObject({ code: "CONFLICT", status: 409 });
  });

  it("checks the replied pending run model during image admission after an intervening message", async () => {
    const pendingAsk = {
      id: "ask-pending",
      seq: 1,
      role: "bot",
      botId: "bot-1",
      authorUserId: null,
      runId: "run-waiting",
      blocks: [{ kind: "ask", text: "Which photo?", status: "pending" }],
    };
    const intervening = {
      id: "msg-intervening",
      seq: 2,
      role: "user",
      botId: null,
      authorUserId: "user-1",
      runId: null,
      blocks: [{ kind: "text", text: "One moment" }],
      replyToMessageId: null,
    };

    const { tx, send } = fixture();
    tx.bot.findFirst.mockResolvedValue({
      id: "bot-1",
      modelProvider: "openrouter",
      modelId: "openai/gpt-4o",
    });
    tx.message.findFirst = vi.fn(async ({ where }: { where: { id?: string } }) =>
      where.id === "ask-pending" ? pendingAsk : intervening,
    ) as never;
    tx.message.findMany = vi.fn().mockResolvedValue([pendingAsk]) as never;
    tx.run.findMany
      .mockResolvedValueOnce([
        {
          id: "run-waiting",
          taskId: "task-waiting",
          status: "waiting_input",
          userId: "user-1",
          trigger: "user",
          modelProvider: "openrouter",
          modelId: "deepseek/deepseek-v4-pro",
          modelPinned: true,
        },
      ] as never)
      .mockResolvedValue([]);

    await expect(
      send(undefined, "confirm", { text: "Here it is", replyToMessageId: "ask-pending" }),
    ).rejects.toMatchObject({ code: "CONFLICT", status: 409 });
    expect(tx.message.create).not.toHaveBeenCalled();
  });
});

const actor = { userId: "member", spaceId: "space" } as Actor;
const image = [{ kind: "image" }] as MessageBlock[];

function organizationModel(supportsImages: boolean | null) {
  return {
    bot: {
      findFirst: async () => ({ modelProvider: null, modelId: null, thinkingLevel: null }),
    },
    spaceMember: {
      findUnique: async () => ({
        organizationModelConnectionId: "shared",
        organizationModelProvider: "openai-compatible",
        organizationModelId: "fixture-vision-model",
      }),
    },
    organizationModelConnection: {
      findFirst: vi.fn(async () => ({ secretId: "fixture", ciphertext: "sealed", supportsImages })),
    },
    deploymentSettings: { findUnique: async () => null },
  };
}

it("uses the organization image setting without runtime configuration", async () => {
  const prisma = organizationModel(true);
  await expect(
    assertThreadImageInput(prisma as unknown as PrismaClient, actor, "bot", image),
  ).resolves.toBeUndefined();
  expect(prisma.organizationModelConnection.findFirst).toHaveBeenCalledOnce();
});

it("uses the selected connection's per-model image setting when secrets are available", async () => {
  const prisma = organizationModel(true);
  await expect(
    assertThreadImageInput(prisma as unknown as PrismaClient, actor, "bot", image, undefined, {
      deployment: null,
      secrets: {
        load: async () =>
          JSON.stringify({
            kind: "openai_compatible",
            baseUrl: "https://models.example.test",
            apiKey: "fixture-key",
            models: { "fixture-vision-model": { images: false } },
          }),
      },
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});

it("reports unknown image capability when the selected organization key cannot be read", async () => {
  const prisma = organizationModel(null);
  await expect(
    assertThreadImageInput(prisma as unknown as PrismaClient, actor, "bot", image, undefined, {
      deployment: null,
      secrets: { load: vi.fn().mockRejectedValue(new Error("fixture key unavailable")) },
    }),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    message: MODEL_IMAGE_INPUT_UNKNOWN,
  });
});
