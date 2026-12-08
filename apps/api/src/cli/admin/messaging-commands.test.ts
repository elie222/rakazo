import type { JobPublisher, SecretStore } from "@rakazo/adapter-kit";
import type { DeploymentMessagingProviderCodec } from "@rakazo/adapters";
import { DeploymentMessagingSettings } from "@rakazo/adapters";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AdminContext } from "./admin-command.js";
import { AdminCommandError } from "./admin-command.js";
import { parseAdminArgs } from "./commands.js";
import {
  messagingRemove,
  messagingSet,
  messagingStatus,
  messagingToggle,
} from "./messaging-commands.js";

const DemoSchema = z.object({
  provider: z.literal("demo"),
  enabled: z.boolean(),
  apiKey: z.string().min(1),
  phoneNumber: z.string().min(1),
});

function createTestSettings() {
  const rows = new Map<string, string>();
  const secretsMap = new Map<string, string>();
  let seq = 0;
  const prisma = {
    integrationProviderConfig: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        rows.has(where.id) ? { id: where.id, ciphertext: rows.get(where.id)! } : null,
      ),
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
      count: vi.fn(async () => 0),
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
    put: vi.fn(async (plaintext: string) => {
      seq += 1;
      const ref = `ref-${seq}`;
      secretsMap.set(ref, plaintext);
      return { id: ref, ref, ciphertext: ref };
    }),
    load: vi.fn(async (ref: string) => secretsMap.get(ref)!),
    delete: vi.fn(async (ref: string) => {
      secretsMap.delete(ref);
    }),
    isRemote: () => false,
    redact: (value: string) => value,
    start: async () => undefined,
    onChange: () => () => undefined,
    close: async () => undefined,
  };

  const codec: DeploymentMessagingProviderCodec<z.infer<typeof DemoSchema>> = {
    provider: "demo",
    parse: (raw) => DemoSchema.parse(raw),
    summarize: (config) => ({
      provider: config.provider,
      enabled: config.enabled,
      address: config.phoneNumber,
    }),
    mount: () => ({
      provider: "demo",
      capabilities: { direct: true, groups: false, receipt: null },
      adapter: {} as never,
    }),
  };

  const jobs = {
    enqueue: vi.fn(async () => undefined),
    enqueueIn: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    cancelIn: vi.fn(async () => undefined),
  } as unknown as JobPublisher;
  const settings = new DeploymentMessagingSettings(prisma, secrets, [codec]);
  const context = { signal: new AbortController().signal } as AdminContext;
  return { settings, jobs, context };
}

describe("admin messaging commands", () => {
  it("parses status, set, pause, enable and remove subcommands", () => {
    expect(parseAdminArgs(["messaging", "status"])).not.toBeNull();
    expect(parseAdminArgs(["messaging", "status", "linq"])).not.toBeNull();
    expect(parseAdminArgs(["messaging", "set", "linq"])).not.toBeNull();
    expect(parseAdminArgs(["messaging", "pause", "linq"])).not.toBeNull();
    expect(parseAdminArgs(["messaging", "enable", "linq"])).not.toBeNull();
    expect(parseAdminArgs(["messaging", "remove", "linq"])).not.toBeNull();
    expect(parseAdminArgs(["messaging", "pause"])).toBeNull();
  });

  it("saves, pauses, enables, reports status and removes without leaking credentials", async () => {
    const { settings, jobs, context } = createTestSettings();

    const initial = await messagingStatus(context, "demo", settings);
    expect(initial.json).toEqual({
      connection: { provider: "demo", configured: false, enabled: false },
    });

    const saved = await messagingSet(context, "demo", {
      input: { apiKey: "top-secret-token", phoneNumber: "+15550002222" },
      settings,
      jobs,
    });
    expect(saved.text).toContain("demo: enabled (+15550002222)");
    expect(saved.text).not.toContain("top-secret-token");
    expect(JSON.stringify(saved.json)).not.toContain("top-secret-token");

    const paused = await messagingToggle(context, "demo", false, { settings, jobs });
    expect(paused.json).toMatchObject({ changed: true, connection: { enabled: false } });

    // Rotating credentials without an explicit enabled flag preserves the paused state.
    const rotatedWhilePaused = await messagingSet(context, "demo", {
      input: { apiKey: "rotated-secret-token", phoneNumber: "+15550002222" },
      settings,
      jobs,
    });
    expect(rotatedWhilePaused.json).toMatchObject({ connection: { enabled: false } });

    const enabled = await messagingToggle(context, "demo", true, { settings, jobs });
    expect(enabled.json).toMatchObject({ changed: true, connection: { enabled: true } });

    const removed = await messagingRemove(context, "demo", { settings, jobs });
    expect(removed.json).toEqual({ provider: "demo", removed: true });

    await expect(messagingToggle(context, "demo", false, { settings, jobs })).rejects.toThrow(
      AdminCommandError,
    );
  });
});
