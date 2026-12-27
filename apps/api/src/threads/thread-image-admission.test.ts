import type { Actor, MessageBlock } from "@rakazo/contracts";
import { MODEL_IMAGE_INPUT_ERROR, MODEL_IMAGE_INPUT_UNKNOWN } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { sendThreadMessage } from "./thread-dispatch.js";
import { assertThreadImageInput } from "./thread-image-admission.js";
import type { ThreadTarget } from "./thread-target.js";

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
    replyToMessageId?: string,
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
        replyToMessageId,
      } as Parameters<typeof sendThreadMessage>[3],
      releaseTakeover,
    );
  return { prisma, tx, send, notify, enqueue, releaseTakeover };
}

describe("current image send admission", () => {
  it("wakes a fresh run without checking takeover or waiting for realtime delivery", async () => {
    const { tx, send, notify, enqueue, releaseTakeover } = fixture();
    tx.run.create.mockResolvedValueOnce({
      id: "run-1",
      taskId: "task-1",
      status: "queued",
      trigger: "user",
      userId: "user-1",
    });
    const delivery = deferred();
    notify.mockReturnValueOnce(delivery.promise);
    const sending = send(undefined, null);
    try {
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledOnce());
      expect(notify).toHaveBeenCalledOnce();
      expect(releaseTakeover).not.toHaveBeenCalled();
    } finally {
      delivery.resolve();
      await sending;
    }
  });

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
    expect(tx.run.create).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("replays an accepted nonce before validating attachments or current capabilities", async () => {
    const { tx, send } = fixture();
    tx.message.findUnique.mockResolvedValue({
      id: "accepted",
      seq: 7,
    });
    tx.run.findMany.mockResolvedValue([
      { id: "accepted-run", taskId: "accepted-task", status: "done" },
    ]);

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
    await expect(send(undefined, "confirm", "ask-1")).rejects.toMatchObject({ code: "CONFLICT" });
    expect(tx.message.create).not.toHaveBeenCalled();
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
    expect(tx.run.create).not.toHaveBeenCalled();
    expect(tx.steeringMessage.create).not.toHaveBeenCalled();
    expect(tx.event.create).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(releaseTakeover).not.toHaveBeenCalled();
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

describe("hosted model credit offering image admission", () => {
  const offering = {
    id: "hosted-vision-offering",
    connectionId: "operator-connection-1",
    provider: "openai-compatible",
    modelId: "vendor/hosted-vision-model",
  };
  const creditEnv = JSON.stringify({ defaultOfferingId: offering.id, offerings: [offering] });

  function creditOfferingFixture(supportsImages: boolean) {
    const systemPrisma = {
      userModelCredential: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          where.id === offering.connectionId
            ? {
                id: offering.connectionId,
                userId: "operator",
                provider: offering.provider,
                secretId: "operator-secret-1",
                supportsImages,
              }
            : null,
        ),
      },
      secret: {
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) =>
          where.id === "operator-secret-1"
            ? { id: "operator-secret-1", ciphertext: "operator-sealed" }
            : null,
        ),
      },
    };
    const tx = {
      bot: {
        findFirst: async () => ({ modelProvider: null, modelId: null, thinkingLevel: null }),
      },
      spaceMember: { findUnique: async () => null },
      userModelPreference: { findFirst: async () => null },
      userModelRoleChoice: { findMany: async () => [] },
      spaceSettingOverride: { findUnique: async () => null },
      userModelCredential: {
        findFirst: async () => null,
        // A tenant-scoped transaction cannot read the operator connection under RLS.
        findUnique: vi.fn(async () => null),
      },
      deploymentSettings: { findUnique: async () => null },
    };
    const secrets = {
      load: vi.fn(async () =>
        JSON.stringify({
          kind: "openai_compatible",
          baseUrl: "https://models.example.test/v1",
          apiKey: "fixture-operator-key",
          models: { [offering.modelId]: { images: supportsImages } },
        }),
      ),
    };
    return { tx, systemPrisma, secrets };
  }

  it("admits images when the default hosted credit offering supports images via systemPrisma", async () => {
    vi.stubEnv("MODEL_CREDIT_OFFERINGS", creditEnv);
    try {
      const { tx, systemPrisma, secrets } = creditOfferingFixture(true);
      await expect(
        assertThreadImageInput(tx as unknown as PrismaClient, actor, "bot", image, undefined, {
          secrets,
          deployment: { provider: "openrouter", model: "openai/gpt-4o" },
          hostedProvider: "openrouter",
          systemPrisma: systemPrisma as unknown as PrismaClient,
        }),
      ).resolves.toBeUndefined();
      expect(systemPrisma.userModelCredential.findUnique).toHaveBeenCalledWith({
        where: { id: offering.connectionId },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects images with MODEL_IMAGE_INPUT_ERROR when the hosted credit offering is text-only", async () => {
    vi.stubEnv("MODEL_CREDIT_OFFERINGS", creditEnv);
    try {
      const { tx, systemPrisma, secrets } = creditOfferingFixture(false);
      await expect(
        assertThreadImageInput(tx as unknown as PrismaClient, actor, "bot", image, undefined, {
          secrets,
          deployment: { provider: "openrouter", model: "openai/gpt-4o" },
          hostedProvider: "openrouter",
          systemPrisma: systemPrisma as unknown as PrismaClient,
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: MODEL_IMAGE_INPUT_ERROR,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not admit via hosted credit offering when the caller has no hosted credits", async () => {
    vi.stubEnv("MODEL_CREDIT_OFFERINGS", creditEnv);
    try {
      const { tx, systemPrisma, secrets } = creditOfferingFixture(true);
      await expect(
        assertThreadImageInput(tx as unknown as PrismaClient, actor, "bot", image, undefined, {
          secrets,
          deployment: { provider: "openrouter", model: "openai/gpt-4o" },
          hostedProvider: undefined,
          systemPrisma: systemPrisma as unknown as PrismaClient,
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: MODEL_IMAGE_INPUT_UNKNOWN,
      });
      expect(systemPrisma.userModelCredential.findUnique).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("passes top-level prisma as systemPrisma from sendThreadMessage for hosted credit offerings", async () => {
    vi.stubEnv("MODEL_CREDIT_OFFERINGS", creditEnv);
    try {
      const { prisma, tx, send } = fixture();
      const { systemPrisma, secrets } = creditOfferingFixture(true);
      tx.bot.findFirst.mockResolvedValue({
        id: "bot-1",
        modelProvider: null,
        modelId: null,
        thinkingLevel: null,
      });
      tx.deploymentSettings.findUnique.mockResolvedValue(null);
      tx.userModelCredential.findFirst.mockResolvedValue(null);
      // Tenant-scoped tx cannot read the operator connection under RLS; top-level prisma can.
      const txFindUnique = vi.fn(async () => null);
      (tx.userModelCredential as Record<string, unknown>).findUnique = txFindUnique;
      (prisma as unknown as Record<string, unknown>).userModelCredential = {
        ...tx.userModelCredential,
        findUnique: systemPrisma.userModelCredential.findUnique,
      };
      (prisma as unknown as Record<string, unknown>).secret = systemPrisma.secret;
      await expect(
        send({
          secrets,
          deployment: { provider: "openrouter", model: "openai/gpt-4o" },
          hostedProvider: "openrouter",
        }),
      ).resolves.toBeDefined();
      expect(txFindUnique).not.toHaveBeenCalled();
      expect(systemPrisma.userModelCredential.findUnique).toHaveBeenCalledWith({
        where: { id: offering.connectionId },
      });
      expect(tx.message.create).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
