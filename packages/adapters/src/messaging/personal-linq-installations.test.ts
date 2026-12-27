import { createHmac } from "node:crypto";
import type { AdapterContext, SecretStore } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { deploymentMessagingCodecs } from "./deployment-messaging-codecs.js";
import {
  PersonalLinqInstallations,
  PersonalLinqMessagingSurface,
} from "./personal-linq-installations.js";

const SIGNING_SECRET = "whsec_dGVzdC1wZXJzb25hbC1saW5xLXNlY3JldC0xMjM0NTY=";

function signWebhook(body: string, secret = SIGNING_SECRET, id = "msg_test_1"): Request {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const rawKey = Buffer.from(secret.slice("whsec_".length), "base64");
  const sig = createHmac("sha256", rawKey).update(`${id}.${timestamp}.${body}`).digest("base64");
  return new Request("https://api.example.test/api/v1/messaging/webhook/linq/inst", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${sig}`,
    },
    body,
  });
}

function createMemoryStore() {
  const secretsMap = new Map<string, string>();
  let seq = 0;
  const secrets: SecretStore = {
    describe: () => ({
      id: "mem",
      contractVersion: "1",
      adapterVersion: "1",
      capabilities: { rotate: false },
    }),
    put: async (value) => {
      const ref = `ref-${++seq}`;
      secretsMap.set(ref, value);
      return { id: ref, ref, ciphertext: ref, keyVersion: "v1" };
    },
    load: async (ref) => {
      const val = secretsMap.get(ref);
      if (!val) throw new Error(`Missing secret ${ref}`);
      return val;
    },
    isRemote: () => false,
    redact: (value: string) => value,
    onChange: () => () => {},
    start: async () => {},
    close: async () => {},
    delete: async (ref: string) => {
      secretsMap.delete(ref);
    },
  };

  type Row = {
    id: string;
    provider: string;
    workspaceId: string;
    workspaceName: string;
    spaceId: string;
    userId: string;
    botId: string;
    ciphertext: string;
  };
  const rows = new Map<string, Row>();

  const prisma = {
    bot: {
      findFirst: vi.fn(async ({ where }: { where: { id: string; userId: string } }) =>
        where.id === "bot-1" && where.userId === "user-1"
          ? { id: "bot-1", name: "Chief", spaceId: "space-1" }
          : null,
      ),
    },
    messagingInstallation: {
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: { id?: string; provider_workspaceId?: { provider: string; workspaceId: string } };
        }) => {
          const match = where.id
            ? rows.get(where.id)
            : [...rows.values()].find(
                (r) =>
                  r.provider === where.provider_workspaceId?.provider &&
                  r.workspaceId === where.provider_workspaceId?.workspaceId,
              );
          if (!match) return null;
          return { ...match, space: { pausedAt: null, deletingAt: null } };
        },
      ),
      findFirst: vi.fn(
        async ({
          where,
        }: {
          where: { id: string; userId: string; provider: { in: string[] } };
        }) => {
          const match = rows.get(where.id);
          if (
            !match ||
            match.userId !== where.userId ||
            !where.provider.in.includes(match.provider)
          )
            return null;
          return match;
        },
      ),
      findMany: vi.fn(async ({ where }: { where: { userId: string } }) =>
        [...rows.values()]
          .filter((r) => r.userId === where.userId)
          .map((r) => ({ ...r, bot: { name: "Chief" } })),
      ),
      create: vi.fn(async ({ data }: { data: Row }) => {
        rows.set(data.id, data);
        return data;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
        const cur = rows.get(where.id)!;
        const next = { ...cur, ...data };
        rows.set(where.id, next);
        return next;
      }),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        rows.delete(where.id);
      }),
    },
    messagingIdentity: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    secretCleanup: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: "sc-1",
        ...data,
      })),
      deleteMany: vi.fn(async () => ({ count: 1 })),
    },
    secretCleanupRecord: {
      upsert: vi.fn(async () => undefined),
      deleteMany: vi.fn(async () => ({ count: 1 })),
    },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
  } as unknown as PrismaClient;

  const jobs = { enqueue: vi.fn(async () => undefined) } as never;
  return { prisma, secrets, jobs, rows, secretsMap };
}

const actor: Actor = {
  userId: "user-1",
  spaceId: "space-1",
  email: "user@example.test",
  isDeploymentOwner: false,
};

const adapterCtx: AdapterContext = {
  operationId: "op-1",
  traceId: "trace-1",
  spaceId: "space-1",
  userId: "user-1",
  signal: new AbortController().signal,
};

describe("PersonalLinqInstallations and PersonalLinqMessagingSurface", () => {
  it("prepares, saves encrypted credentials, routes scoped WhatsApp webhooks, and removes cleanly", async () => {
    const { prisma, secrets, jobs, secretsMap } = createMemoryStore();
    const store = new PersonalLinqInstallations(prisma, secrets, jobs, "https://api.example.test");

    const prepared = store.prepare("linq-whatsapp");
    expect(prepared.webhookUrl).toBe(
      `https://api.example.test/api/v1/messaging/webhook/linq-whatsapp/${prepared.id}`,
    );

    const saved = await store.save(actor, {
      id: prepared.id,
      provider: "linq-whatsapp",
      botId: "bot-1",
      phoneNumber: "+33155500001",
      apiKey: "sk_live_user_wa",
      signingSecret: SIGNING_SECRET,
      allowedMarkets: "EEA, BR, TR",
    });

    expect(saved.phoneNumber).toBe("+33155500001");
    expect(saved.webhookUrl).toBe(prepared.webhookUrl);
    expect(JSON.stringify(saved)).not.toContain("sk_live_user_wa");
    expect(secretsMap.size).toBe(1);

    const listed = await store.list(actor);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(prepared.id);

    const surface = new PersonalLinqMessagingSurface(store, {
      linqWhatsappTransport: {
        baseURL: "https://whatsapp.linq.example.test/v1",
        fetch: vi.fn(async () => Response.json({ id: "wa-out-1" }, { status: 200 })),
      },
    });
    expect(await surface.describePlatform("linq")).toMatchObject({
      provider: "linq",
      capabilities: { direct: true, groups: true, receipt: "typing", files: true },
    });
    const received: unknown[] = [];
    surface.onInbound(async (event) => {
      received.push(event);
    });

    const createdAt = new Date().toISOString();
    const payload = JSON.stringify({
      type: "message.received",
      timestamp: createdAt,
      data: {
        customer: "+33612345678",
        customer_kind: "phone_number",
        message: {
          id: "wa-in-1",
          chat_id: "chat-42",
          direction: "inbound",
          from: "+33155500001",
          status: "received",
          created_at: createdAt,
          parts: [{ type: "text", body: "hello from whatsapp" }],
        },
      },
    });

    const ok = await surface.handleInstallationWebhook(
      "linq-whatsapp",
      prepared.id,
      signWebhook(payload),
    );
    expect(ok?.status).toBe(200);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      type: "message",
      provider: "linq-whatsapp",
      installationId: prepared.id,
      installationSpaceId: "space-1",
      installationBotId: "bot-1",
      handle: `${prepared.id}:wa-in-1`,
      from: `${prepared.id}:33612345678`,
      threadId: `linq-whatsapp~${prepared.id}:chat-42`,
      content: "hello from whatsapp",
    });

    const sent = await surface.sendToThread(
      { threadId: `linq-whatsapp~${prepared.id}:chat-42`, body: "hi back" },
      adapterCtx,
    );
    expect(sent.handle).toBe(`${prepared.id}:wa-out-1`);

    expect(await store.remove(actor, prepared.id)).toBe(true);
    expect(await store.list(actor)).toHaveLength(0);
    await surface.shutdown();
  });

  it("registers deployment codecs for all self-hosted messaging platforms", () => {
    const providers = deploymentMessagingCodecs.map((codec) => codec.provider);
    expect(providers).toEqual(
      expect.arrayContaining([
        "slack",
        "teams",
        "telegram",
        "linq-whatsapp",
        "whatsapp",
        "linq",
        "sendblue",
        "lark",
      ]),
    );
  });
});
