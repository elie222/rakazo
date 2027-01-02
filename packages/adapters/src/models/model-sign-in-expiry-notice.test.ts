import type { NotificationMessage, NotificationProvider, SecretStore } from "@rakazo/adapter-kit";
import { DAY_MS } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { expiringModelSignInAt } from "./model-connect.js";
import { parseModelSecret, serializeModelSecret } from "./model-secret.js";
import { notifyExpiringModelSignIns } from "./model-sign-in-expiry-notice.js";

const activeOAuth = {
  kind: "oauth" as const,
  credential: {
    type: "oauth" as const,
    access: "fake-access",
    refresh: "fake-refresh",
    expires: Date.UTC(2027, 0, 1),
  },
};

describe("expiringModelSignInAt", () => {
  const now = Date.UTC(2026, 11, 22, 12, 0, 0);

  it("returns undefined outside the warning window and an ISO timestamp inside it", () => {
    const fresh = new Date(now - 20 * DAY_MS);
    expect(expiringModelSignInAt("anthropic", activeOAuth, fresh, now)).toBeUndefined();

    const day25 = new Date(now - 25 * DAY_MS);
    expect(expiringModelSignInAt("anthropic", activeOAuth, day25, now)).toBe(
      new Date(day25.getTime() + 28 * DAY_MS).toISOString(),
    );
  });

  it("prefers a provider-reported signInExpiresAt over the fixed fallback lifetime", () => {
    const explicit = now + 2 * DAY_MS;
    const roundTripped = parseModelSecret(
      serializeModelSecret({ ...activeOAuth, signInExpiresAt: explicit }),
    );
    expect(expiringModelSignInAt("anthropic", roundTripped, new Date(now), now)).toBe(
      new Date(explicit).toISOString(),
    );
  });

  it("omits retired credentials and providers without a fixed sign-in lifetime", () => {
    const day26 = new Date(now - 26 * DAY_MS);
    expect(
      expiringModelSignInAt("anthropic", { kind: "oauth", reconnectRequired: true }, day26, now),
    ).toBeUndefined();
    expect(expiringModelSignInAt("openai-codex", activeOAuth, day26, now)).toBeUndefined();
  });
});

describe("notifyExpiringModelSignIns", () => {
  const now = Date.UTC(2026, 11, 22, 12, 0, 0);

  function harness(options: {
    candidates: Array<{
      id: string;
      userId: string;
      provider: string;
      secretId: string;
      ciphertext: string;
      createdAt: Date;
    }>;
    activeRoutine?: { spaceId: string; botId: string; threadId: string } | null;
    claimedCount?: number;
  }) {
    const sent: NotificationMessage[] = [];
    const alerts: Array<{ title: string; body: string }> = [];
    const prisma = {
      $queryRaw: vi.fn(async () => options.candidates),
      routine: {
        findFirst: vi.fn(async () =>
          options.activeRoutine
            ? { ...options.activeRoutine, userId: "user-1", memberUserId: null }
            : null,
        ),
      },
      bot: {
        findFirst: vi.fn(async () =>
          options.activeRoutine
            ? { conversationMode: "shared", thread: { id: options.activeRoutine.threadId } }
            : null,
        ),
      },
      thread: { findFirst: vi.fn(async () => null) },
      run: { findFirst: vi.fn(async () => null) },
      userModelCredential: {
        updateMany: vi.fn(async () => ({ count: options.claimedCount ?? 1 })),
      },
    } as unknown as PrismaClient;
    const secretStore: Pick<SecretStore, "load"> = {
      load: vi.fn(async (ciphertext: string) => ciphertext),
    };
    const events: Pick<ThreadEvents, "publishChatAlert"> = {
      publishChatAlert: vi.fn(async (_userId, alert) => {
        alerts.push({ title: alert.title, body: alert.body });
      }),
    };
    const notifications: NotificationProvider = {
      describe: () => ({
        id: "test",
        contractVersion: "1",
        adapterVersion: "0.1.0",
        capabilities: { push: true, email: false },
      }),
      send: vi.fn(async (message) => {
        sent.push(message);
      }),
    };
    return { prisma, secretStore, events, notifications, sent, alerts };
  }

  it("claims and notifies active users once before their sign-in expires", async () => {
    const h = harness({
      candidates: [
        {
          id: "cred-1",
          userId: "user-1",
          provider: "anthropic",
          secretId: "sec-1",
          ciphertext: serializeModelSecret(activeOAuth),
          createdAt: new Date(now - 25 * DAY_MS),
        },
      ],
      activeRoutine: { spaceId: "space-1", botId: "bot-1", threadId: "thread-1" },
    });

    await notifyExpiringModelSignIns({ ...h, now: () => now })();

    expect(h.prisma.userModelCredential.updateMany).toHaveBeenCalledWith({
      where: {
        id: "cred-1",
        secretId: "sec-1",
        OR: [
          { signInExpiryNotifiedSecretId: null },
          { signInExpiryNotifiedSecretId: { not: "sec-1" } },
        ],
      },
      data: { signInExpiryNotifiedSecretId: "sec-1" },
    });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({
      kind: "failure",
      title: "Claude subscription sign-in ending soon",
      body: expect.stringContaining("ends in 3 days"),
    });
    expect(h.alerts).toHaveLength(1);
  });

  it("skips dormant accounts and retired credentials", async () => {
    const h = harness({
      candidates: [
        {
          id: "cred-retired",
          userId: "user-1",
          provider: "anthropic",
          secretId: "sec-retired",
          ciphertext: serializeModelSecret({ kind: "oauth", reconnectRequired: true }),
          createdAt: new Date(now - 26 * DAY_MS),
        },
        {
          id: "cred-dormant",
          userId: "user-2",
          provider: "anthropic",
          secretId: "sec-dormant",
          ciphertext: serializeModelSecret(activeOAuth),
          createdAt: new Date(now - 26 * DAY_MS),
        },
      ],
      activeRoutine: null,
    });

    await notifyExpiringModelSignIns({ ...h, now: () => now })();

    expect(h.secretStore.load).not.toHaveBeenCalled();
    expect(h.sent).toHaveLength(0);
    expect(h.prisma.userModelCredential.updateMany).not.toHaveBeenCalled();
  });

  it("releases the claim only when all delivery channels fail so a later sweep retries", async () => {
    const h = harness({
      candidates: [
        {
          id: "cred-retry",
          userId: "user-1",
          provider: "anthropic",
          secretId: "sec-retry",
          ciphertext: serializeModelSecret(activeOAuth),
          createdAt: new Date(now - 25 * DAY_MS),
        },
      ],
      activeRoutine: { spaceId: "space-1", botId: "bot-1", threadId: "thread-1" },
    });
    vi.mocked(h.events.publishChatAlert!).mockRejectedValueOnce(new Error("alert outage"));
    vi.mocked(h.notifications.send).mockRejectedValueOnce(new Error("push outage"));

    await notifyExpiringModelSignIns({ ...h, now: () => now })();

    expect(h.prisma.userModelCredential.updateMany).toHaveBeenCalledWith({
      where: { id: "cred-retry", signInExpiryNotifiedSecretId: "sec-retry" },
      data: { signInExpiryNotifiedSecretId: null },
    });
  });
});
