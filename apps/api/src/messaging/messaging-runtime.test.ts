import { deferred } from "@rakazo/core/test-async";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { InboundAttachmentStore } from "./inbound-attachments.js";
import { DOWNLOAD_BUDGET_FILES } from "./intake/limits.js";
import { createInboundAttachmentStores, startMessagingRuntime } from "./messaging-runtime.js";
import { StaleInstallationBotError } from "./team-chat-bridge.js";

const directMessages = vi.hoisted(() => ({
  prepareHandOff: vi.fn(async () => undefined),
  handOffPending: vi.fn(async () => undefined),
}));

vi.mock("./messaging-inbound.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createMessagingInboundHandler: () =>
    Object.assign(
      vi.fn(async () => undefined),
      directMessages,
    ),
}));

const teamChatInbound = vi.hoisted(() => ({ handle: vi.fn() }));

vi.mock("./team-chat-inbound.js", () => ({
  createTeamChatInboundHandler: () => teamChatInbound.handle,
}));

describe("startMessagingRuntime", () => {
  it("makes pending settle jobs due soon once receiving stops, before the rest of the stop", async () => {
    const messaging = {
      onInbound: vi.fn(),
      stopReceiving: vi.fn(async () => undefined),
      shutdown: vi.fn(async () => undefined),
      platforms: () => [],
      acknowledge: vi.fn(),
      handleWebhook: vi.fn(),
    };
    const runtime = await startMessagingRuntime({
      app: new Hono(),
      prisma: {} as never,
      events: {} as never,
      jobs: {} as never,
      sandbox: {} as never,
      secrets: {} as never,
      artifacts: {} as never,
      env: { maxUploadSizeBytes: 10, messagingOpenSignup: false } as never,
      messaging: messaging as never,
      messagingInstallations: undefined,
      delivery: {} as never,
      teamChat: {} as never,
    });

    // The app stops receiving early in its shutdown, then drains connections and runs.
    await runtime.stopReceiving();
    expect(directMessages.prepareHandOff).toHaveBeenCalled();
    expect(directMessages.handOffPending).not.toHaveBeenCalled();

    await runtime.stop();
    expect(directMessages.handOffPending).toHaveBeenCalledOnce();
    expect(directMessages.prepareHandOff.mock.invocationCallOrder[0]).toBeLessThan(
      directMessages.handOffPending.mock.invocationCallOrder[0]!,
    );
  });
});

describe("a workspace message scoped before its workspace moved to another bot", () => {
  async function receive(activeBotId: string | null) {
    let deliver: ((event: unknown) => Promise<void>) | undefined;
    const messaging = {
      onInbound: vi.fn((sink) => {
        deliver = sink;
      }),
      platforms: () => [],
      acknowledge: vi.fn(),
      handleWebhook: vi.fn(),
      initialize: vi.fn(async () => undefined),
    };
    const messagingInstallations = { activeBotId: vi.fn(async () => activeBotId) };
    await startMessagingRuntime({
      app: new Hono(),
      prisma: {} as never,
      events: {} as never,
      jobs: {} as never,
      sandbox: {} as never,
      secrets: {} as never,
      artifacts: {} as never,
      env: { maxUploadSizeBytes: 10, messagingOpenSignup: false } as never,
      messaging: messaging as never,
      messagingInstallations: messagingInstallations as never,
      delivery: {} as never,
      teamChat: {} as never,
    });
    teamChatInbound.handle
      .mockReset()
      .mockRejectedValueOnce(new StaleInstallationBotError())
      .mockResolvedValue(undefined);
    await deliver?.({
      type: "message",
      installationId: "installation-1",
      installationBotId: "bot-old",
      workspaceId: "T1",
      isDirect: false,
    });
    return teamChatInbound.handle;
  }

  it("is handled by the bot the workspace answers as now", async () => {
    const handle = await receive("bot-new");
    expect(handle).toHaveBeenCalledTimes(2);
    expect(handle.mock.calls[1]?.[0]).not.toBe(handle.mock.calls[0]?.[0]);
  });

  it("is dropped when the workspace is gone", async () => {
    expect(await receive(null)).toHaveBeenCalledTimes(1);
  });
});

describe("createInboundAttachmentStores", () => {
  it("keeps team-chat files out of the direct-message download budget", async () => {
    const stores = createInboundAttachmentStores({
      prisma: { artifact: { findFirst: vi.fn(async () => null) } } as never,
      // Nothing is kept: the test only watches which downloads start.
      artifacts: {
        put: vi.fn(async () => {
          throw new Error("not kept in this test");
        }),
      } as never,
      maxUploadSizeBytes: 10,
    });
    const store = (to: InboundAttachmentStore, name: string, fetch: () => Promise<Uint8Array>) =>
      to({
        spaceId: "space-1",
        userId: "user-1",
        botId: "bot-1",
        attachment: { name, mimeType: "image/jpeg", fetch },
        clientNonce: name,
        downloadTimeoutMs: 60_000,
      });
    // Direct-message files of unreported size fill the budget.
    const held = deferred<Uint8Array>();
    const direct = Array.from({ length: DOWNLOAD_BUDGET_FILES }, (_, index) =>
      store(stores.direct, `photo-${index}.jpg`, () => held.promise),
    );
    const nextDirect = vi.fn(async () => new Uint8Array([1]));
    const teamChat = vi.fn(async () => new Uint8Array([1]));
    const waiting = [
      store(stores.direct, "photo-next.jpg", nextDirect),
      store(stores.teamChat, "channel.jpg", teamChat),
    ];
    // Each ends in the artifact store this test leaves out.
    const ended = Promise.allSettled([...direct, ...waiting]);

    await vi.waitFor(() => expect(teamChat).toHaveBeenCalledOnce());
    expect(nextDirect).not.toHaveBeenCalled();
    held.resolve(new Uint8Array([1]));
    await ended;
    expect(nextDirect).toHaveBeenCalledOnce();
  });
});
