import { createMockAdapter } from "@chat-adapter/tests";
import type { AdapterContext, JobPublisher, SecretStore } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { MessagingSendError } from "./chat-sdk-surface.js";
import {
  deploymentMessagingCodecs,
  deploymentMessagingDescriptor,
} from "./deployment-messaging-codecs.js";
import type { DeploymentMessagingProviderCodec } from "./deployment-messaging-settings.js";
import {
  DeploymentMessagingSettings,
  deploymentMessagingRecordId,
  deploymentMessagingRowId,
} from "./deployment-messaging-settings.js";
import { DeploymentMessagingSurface } from "./deployment-messaging-surface.js";

const TestConfigSchema = z.object({
  provider: z.literal("demo"),
  enabled: z.boolean(),
  apiKey: z.string().min(1),
  phoneNumber: z.string().min(1),
});
type TestConfig = z.infer<typeof TestConfigSchema>;

function createMemoryStore() {
  const rows = new Map<string, string>();
  const secretsMap = new Map<string, string>();
  const listeners = new Set<(ref: string) => void>();
  let seq = 0;

  const prisma = {
    integrationProviderConfig: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const ciphertext = rows.get(where.id);
        return ciphertext ? { id: where.id, ciphertext } : null;
      }),
      upsert: vi.fn(
        async ({
          where,
          create,
          update,
        }: {
          where: { id: string };
          create: { id: string; ciphertext: string };
          update: { ciphertext: string };
        }) => {
          const ciphertext = rows.has(where.id) ? update.ciphertext : create.ciphertext;
          rows.set(where.id, ciphertext);
          return { id: where.id, ciphertext };
        },
      ),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        rows.delete(where.id);
      }),
      count: vi.fn(
        async ({ where }: { where: { ciphertext: string } }) =>
          [...rows.values()].filter((c) => c === where.ciphertext).length,
      ),
    },
    secret: { count: vi.fn(async () => 0) },
    botSecret: { count: vi.fn(async () => 0) },
    vaultCredential: { count: vi.fn(async () => 0) },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
  } as unknown as PrismaClient;

  const secrets: SecretStore = {
    describe: () => ({
      id: "memory",
      contractVersion: "1",
      adapterVersion: "1",
      capabilities: { rotate: false },
    }),
    put: vi.fn(async (plaintext: string, _ctx, opts) => {
      seq += 1;
      const ref = `ref:${opts?.recordId}:${seq}`;
      secretsMap.set(ref, plaintext);
      return { id: ref, ref, ciphertext: ref };
    }),
    load: vi.fn(async (ref: string) => {
      const value = secretsMap.get(ref);
      if (!value) throw new Error("missing secret");
      return value;
    }),
    delete: vi.fn(async (ref: string) => {
      secretsMap.delete(ref);
      for (const listener of listeners) listener(ref);
    }),
    isRemote: () => false,
    redact: (value: string) => value,
    start: async () => undefined,
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: async () => undefined,
  };

  const jobs = {
    enqueue: vi.fn(async () => undefined),
    enqueueIn: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    cancelIn: vi.fn(async () => undefined),
  } as unknown as JobPublisher;

  return { prisma, secrets, jobs, rows, secretsMap };
}

const context: AdapterContext = {
  operationId: "op-1",
  traceId: "trace-1",
  spaceId: "",
  userId: "operator",
  signal: new AbortController().signal,
};

function createTestCodec(sent: Array<{ apiKey: string; body: string }>) {
  const codec: DeploymentMessagingProviderCodec<TestConfig> = {
    provider: "demo",
    parse: (raw) => TestConfigSchema.parse(raw),
    summarize: (config) => ({
      provider: config.provider,
      enabled: config.enabled,
      address: config.phoneNumber,
    }),
    mount: (config) => ({
      provider: "demo",
      address: config.phoneNumber,
      capabilities: { direct: true, groups: false, receipt: null, replyOnly: true },
      adapter: createMockAdapter("demo", {
        handleWebhook: vi.fn(async () => new Response("ok", { status: 200 })),
        postMessage: vi.fn(async (threadId: string, message: unknown) => {
          sent.push({ apiKey: config.apiKey, body: String(message) });
          return { id: `m-${sent.length}`, threadId, raw: {} };
        }),
      }),
    }),
  };
  return codec;
}

describe("DeploymentMessagingSettings and DeploymentMessagingSurface", () => {
  it("encrypts, caches, pauses, re-enables and removes a deployment connection without exposing secrets", async () => {
    const store = createMemoryStore();
    const sent: Array<{ apiKey: string; body: string }> = [];
    const settings = new DeploymentMessagingSettings(store.prisma, store.secrets, [
      createTestCodec(sent),
    ]);
    const surface = new DeploymentMessagingSurface(settings);

    // Initially absent: not advertised, webhook returns 404.
    expect(await surface.resolvePlatforms()).toEqual([]);
    const beforeHook = await surface.handleWebhook(
      "demo",
      new Request("https://api.example.test/api/v1/messaging/webhook/demo", { method: "POST" }),
    );
    expect(beforeHook?.status).toBe(404);

    // Save encrypted config using integration-provider recordId convention.
    const saved = await settings.save(
      "demo",
      { provider: "demo", enabled: true, apiKey: "secret-key-1", phoneNumber: "+15550001111" },
      context,
      store.jobs,
    );
    expect(saved).toEqual({
      provider: "demo",
      configured: true,
      enabled: true,
      address: "+15550001111",
    });
    expect(JSON.stringify(saved)).not.toContain("secret-key-1");
    expect(store.rows.has(deploymentMessagingRowId("demo"))).toBe(true);
    expect(store.rows.get(deploymentMessagingRowId("demo"))).toContain(
      deploymentMessagingRecordId("demo"),
    );

    // Enabled: advertised in resolvePlatforms/resolveAddresses, webhook accepted, send uses key 1.
    expect((await surface.resolvePlatforms()).map((p) => p.provider)).toEqual(["demo"]);
    expect(await surface.resolveAddresses()).toEqual({ demo: "+15550001111" });
    const okHook = await surface.handleWebhook(
      "demo",
      new Request("https://api.example.test/api/v1/messaging/webhook/demo", { method: "POST" }),
    );
    expect(okHook?.status).toBe(200);
    await surface.sendToThread({ threadId: "demo:chat-1", body: "hello" }, context);
    expect(sent).toEqual([{ apiKey: "secret-key-1", body: "hello" }]);

    // Pause: webhook refuses with 404, hidden from settings, sends throw paused error so outbox holds them,
    // while describePlatform still exposes reply-only/outbound rules for recording and retries.
    const paused = await settings.setEnabled("demo", false, context, store.jobs);
    expect(paused.changed).toBe(true);
    expect(await surface.resolvePlatforms()).toEqual([]);
    expect(await surface.resolveAddresses()).toEqual({});
    expect(await surface.describePlatform("demo")).toMatchObject({
      provider: "demo",
      capabilities: { replyOnly: true },
    });
    const loadCallsBefore = (store.secrets.load as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(await surface.describePlatform("demo")).toMatchObject({ provider: "demo" });
    expect((store.secrets.load as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
      loadCallsBefore,
    );
    const pausedHook = await surface.handleWebhook(
      "demo",
      new Request("https://api.example.test/api/v1/messaging/webhook/demo", { method: "POST" }),
    );
    expect(pausedHook?.status).toBe(404);
    const sendErr = await surface
      .sendToThread({ threadId: "demo:chat-1", body: "while paused" }, context)
      .catch((error: unknown) => error);
    expect(sendErr).toBeInstanceOf(MessagingSendError);
    expect((sendErr as MessagingSendError).paused).toBe(true);
    expect((sendErr as MessagingSendError).permanent).toBe(false);

    // Re-enable on the same line: traffic and sends resume without restart.
    const resumed = await settings.setEnabled("demo", true, context, store.jobs);
    expect(resumed.changed).toBe(true);
    expect(await surface.resolveAddresses()).toEqual({ demo: "+15550001111" });
    await surface.sendToThread({ threadId: "demo:chat-1", body: "after resume" }, context);
    expect(sent).toEqual([
      { apiKey: "secret-key-1", body: "hello" },
      { apiKey: "secret-key-1", body: "after resume" },
    ]);

    // Rotate credentials: new sends pick up the rotated key.
    await settings.save(
      "demo",
      { provider: "demo", enabled: true, apiKey: "secret-key-2", phoneNumber: "+15550001111" },
      context,
      store.jobs,
    );
    await surface.sendToThread({ threadId: "demo:chat-1", body: "rotated" }, context);
    expect(sent.at(-1)).toEqual({ apiKey: "secret-key-2", body: "rotated" });

    // Remove deletes config and cleans up secret.
    expect(await settings.remove("demo", store.jobs)).toBe(true);
    expect(await surface.resolvePlatforms()).toEqual([]);
    await surface.shutdown();
  });

  it("round-trips Telegram Business mode through the deployment codec and UI descriptor", () => {
    const codec = deploymentMessagingCodecs.find((entry) => entry.provider === "telegram")!;
    const parsedOn = codec.parse({
      provider: "telegram",
      enabled: true,
      botToken: "tg-token",
      webhookSecret: "tg-secret",
      businessMode: "on",
    });
    const summaryOn = codec.summarize(parsedOn);
    expect(summaryOn.details).toEqual({ businessMode: "on" });
    expect(
      deploymentMessagingDescriptor("telegram", summaryOn.details).fields.find(
        (field) => field.key === "businessMode",
      )?.defaultValue,
    ).toBe("on");

    const parsedDraft = codec.parse({
      provider: "telegram",
      enabled: true,
      botToken: "tg-token",
      webhookSecret: "tg-secret",
      businessMode: "draft",
    });
    const summaryDraft = codec.summarize(parsedDraft);
    expect(summaryDraft.details).toEqual({ businessMode: "draft" });
    expect(
      deploymentMessagingDescriptor("telegram", summaryDraft.details).fields.find(
        (field) => field.key === "businessMode",
      )?.defaultValue,
    ).toBe("draft");
    expect(codec.mount(parsedDraft, {}).capabilities.businessDraftApproval).toBe(true);

    // Legacy boolean true stored before draft mode was added still reads as "on".
    const parsedLegacy = codec.parse({
      provider: "telegram",
      enabled: true,
      botToken: "tg-token",
      webhookSecret: "tg-secret",
      businessMode: true,
    });
    expect(codec.summarize(parsedLegacy).details).toEqual({ businessMode: "on" });

    expect(
      deploymentMessagingDescriptor("telegram").fields.find((field) => field.key === "businessMode")
        ?.defaultValue,
    ).toBe("off");
  });

  it("keeps saved Linq WhatsApp markets when the edit form is resubmitted", () => {
    const codec = deploymentMessagingCodecs.find((entry) => entry.provider === "linq-whatsapp")!;
    const saved = codec.parse({
      provider: "linq-whatsapp",
      apiKey: "linq-key",
      signingSecret: `whsec_${Buffer.alloc(32, 1).toString("base64")}`,
      phoneNumber: "+33155500001",
      allowedMarkets: "TR, BR",
    });
    const shown = deploymentMessagingDescriptor(
      "linq-whatsapp",
      codec.summarize(saved).details,
    ).fields.find((field) => field.key === "allowedMarkets")?.defaultValue;
    expect(codec.parse({ ...saved, allowedMarkets: shown })).toEqual(saved);
  });
});
