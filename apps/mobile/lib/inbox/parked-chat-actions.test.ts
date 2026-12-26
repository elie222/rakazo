import { deferred } from "@rakazo/core/test-async";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MobileBot, MobileGroup } from "../api/mobile-types";
import type { ParkedAccount } from "../api/server-sessions";
import { accountKey } from "../preferences/all-accounts";
import type { AccountChat, AccountPinned, ParkedChatActionDeps } from "./parked-chat-actions";
import {
  applyParkedChatOverrides,
  buildUnifiedAccountRows,
  parkedChatKey,
  parkedInboxChats,
  parkedInboxQueryKey,
  patchSpaceChat,
  resetParkedChatActionsForTest,
  runParkedChatMutation,
  runParkedSectionMutation,
  useParkedChatOverrides,
  waitForParkedAccountActions,
} from "./parked-chat-actions";

const SERVER_B = "https://server-b.example.com";
const SERVER_C = "https://server-c.example.com";

function makeAccount(apiBase: string, userId: string, email: string, leftAt = 1000): ParkedAccount {
  return { apiBase, userId, email, headers: { "x-custom": userId }, leftAt };
}

function makeBot(id: string, name: string, overrides: Partial<MobileBot> = {}): MobileBot {
  return {
    id,
    name,
    preview: "",
    color: "gray",
    computerMode: "team",
    notifyOnFinish: true,
    threadId: `thread-${id}`,
    pinned: false,
    status: "idle",
    sectionId: null,
    archivedAt: null,
    unread: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
    modelProvider: null,
    modelId: null,
    thinkingLevel: null,
    autoSpeak: false,
    fleetManagement: false,
    ...overrides,
  };
}

function makeGroup(id: string, name: string, overrides: Partial<MobileGroup> = {}): MobileGroup {
  return {
    id,
    name,
    preview: "",
    pinned: false,
    sectionId: null,
    archivedAt: null,
    unread: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
    members: [],
    ...overrides,
  };
}

function makeDeps(
  accounts: ParkedAccount[],
  overrides: Partial<ParkedChatActionDeps> = {},
): ParkedChatActionDeps {
  return {
    loadServerSession: vi.fn(async (_apiBase, userId) => ({
      ok: true as const,
      value: { token: `token-${userId}`, spaceId: `space-${userId}`, organizationSpaces: {} },
    })),
    parkedAccounts: () => accounts,
    serverFor: (account) => ({ apiBase: account.apiBase, headers: account.headers }),
    sessionRpc: vi.fn(async () => ({ ok: true as const, data: undefined })),
    isActiveAccount: () => false,
    cancelQuery: vi.fn(async () => undefined),
    patchQueryData: vi.fn(),
    invalidateQuery: vi.fn(async () => undefined),
    notifyInboxChanged: vi.fn(),
    ...overrides,
  };
}

describe("parked-chat-actions", () => {
  beforeEach(() => {
    resetParkedChatActionsForTest();
  });

  it("places pinned tiles atop each server section, folds snoozed chats, and hides everything on collapse", () => {
    const accountB = makeAccount(SERVER_B, "user-b", "b@example.com");
    const accountC = makeAccount(SERVER_C, "user-c", "c@example.com");
    const now = Date.parse("2026-01-04T00:00:00.000Z");

    const spaceB = {
      id: "space-b",
      bots: [
        makeBot("shared-id", "B Pinned", { pinned: true }),
        makeBot("b-recent", "B Recent", { updatedAt: "2026-01-03T00:00:00.000Z" }),
        makeBot("b-snoozed", "B Snoozed", { snoozedUntil: "2026-01-05T00:00:00.000Z" }),
      ],
      groups: [makeGroup("g-1", "B Team", { pinned: true })],
      botSections: [{ id: "sec-1", name: "Work", position: 0, createdAt: "", updatedAt: "" }],
    };
    const spaceC = {
      id: "space-c",
      bots: [makeBot("shared-id", "C Pinned", { pinned: true })],
      groups: [],
      botSections: [],
    };
    const splitB = parkedInboxChats(spaceB, now);
    const splitC = parkedInboxChats(spaceC, now);

    const keyB = accountKey(accountB);
    const keyC = accountKey(accountC);
    const ordered = [
      { kind: "active" as const, key: "active", title: { server: "Server A", email: "" } },
      {
        kind: "parked" as const,
        key: keyB,
        account: accountB,
        title: { server: "Server B", email: "b@example.com" },
        space: spaceB,
        ...splitB,
        totalCount: splitB.pinned.length + splitB.chats.length + splitB.snoozed.length,
        status: null,
      },
      {
        kind: "parked" as const,
        key: keyC,
        account: accountC,
        title: { server: "Server C", email: "c@example.com" },
        space: spaceC,
        ...splitC,
        totalCount: splitC.pinned.length + splitC.chats.length + splitC.snoozed.length,
        status: null,
      },
    ];

    const expanded = buildUnifiedAccountRows({
      ordered,
      collapsed: new Set(),
      canPersistOrder: true,
      activeRows: [
        {
          type: "pinned",
          chats: [{ kind: "bot", bot: makeBot("a-1", "A Pinned", { pinned: true }) }],
        },
      ],
      activeChatCount: 1,
      hasActiveEnd: false,
    });
    expect(expanded.map((row) => row.type)).toEqual([
      "accountTitle",
      "pinned",
      "accountTitle",
      "accountPinned",
      "accountChat",
      "heading",
      "accountTitle",
      "accountPinned",
    ]);
    const pinnedB = expanded[3] as AccountPinned;
    const chatB = expanded[4] as AccountChat;
    expect(pinnedB.chats.map((c) => (c.kind === "bot" ? c.bot.name : c.group.name))).toEqual([
      "B Pinned",
      "B Team",
    ]);
    expect(pinnedB.sections).toEqual(spaceB.botSections);
    expect(chatB.chat.type === "bot" && chatB.chat.bot.name).toBe("B Recent");

    // Expanding the snoozed heading reveals the snoozed chat row so the user can unsnooze it.
    const withSnoozedOpen = buildUnifiedAccountRows({
      ordered,
      collapsed: new Set(),
      openSections: new Set([`${keyB}:snoozed`]),
      canPersistOrder: true,
      activeRows: [],
      activeChatCount: 0,
      hasActiveEnd: false,
    });
    expect(
      withSnoozedOpen.some(
        (row) =>
          row.type === "accountChat" && row.chat.type === "bot" && row.chat.bot.id === "b-snoozed",
      ),
    ).toBe(true);

    // Collapsing Server B hides pinned tiles, active rows, and snoozed heading, showing total count.
    const collapsed = buildUnifiedAccountRows({
      ordered,
      collapsed: new Set([keyB]),
      canPersistOrder: true,
      activeRows: [],
      activeChatCount: 0,
      hasActiveEnd: false,
    });
    const titleB = collapsed.find((row) => row.type === "accountTitle" && row.accountKey === keyB);
    expect(titleB?.type === "accountTitle" && titleB.count).toBe(4);
    expect(collapsed.some((row) => row.type === "accountPinned" && row.account === accountB)).toBe(
      false,
    );
    expect(collapsed.some((row) => row.type === "heading" && row.key === `${keyB}:snoozed`)).toBe(
      false,
    );
  });

  it("optimistically archives a parked chat, cancels stale reads before patching cache, and rolls back on failure", async () => {
    const accountB = makeAccount(SERVER_B, "user-b", "b@example.com");
    const space = {
      id: "space-b",
      bots: [makeBot("bot-1", "Helper"), makeBot("bot-2", "Keep")],
      groups: [],
    };
    const write = deferred<{ ok: true; data: undefined } | { ok: false; error?: string }>();
    const order: string[] = [];
    let cachedSpace: typeof space | null | undefined = space;
    const deps = makeDeps([accountB], {
      sessionRpc: vi.fn(async () => write.promise),
      cancelQuery: vi.fn(async () => {
        order.push("cancel");
      }),
      patchQueryData: vi.fn((_key, patch) => {
        order.push("patch");
        cachedSpace = patchSpaceChat(cachedSpace, patch);
      }),
      invalidateQuery: vi.fn(async () => {
        order.push("invalidate");
      }),
    });

    const pending = runParkedChatMutation(
      {
        account: accountB,
        spaceId: "space-b",
        kind: "bot",
        chatId: "bot-1",
        patch: { type: "remove", kind: "bot", chatId: "bot-1" },
        proc: "bots/archive",
        body: { botId: "bot-1" },
      },
      deps,
    );

    // Optimistic removal hides bot-1 immediately before the network responds.
    const optimistic = applyParkedChatOverrides(
      accountB,
      space,
      new Map([[parkedChatKey(accountB, "bot", "bot-1"), { removed: true }]]),
    );
    expect(optimistic.bots.map((b) => b.id)).toEqual(["bot-2"]);

    write.resolve({ ok: true, data: undefined });
    await expect(pending).resolves.toEqual({ ok: true });
    expect(order).toEqual(["cancel", "patch", "invalidate"]);
    expect(deps.cancelQuery).toHaveBeenCalledWith(parkedInboxQueryKey(accountB));
    expect(cachedSpace?.bots.map((b) => b.id)).toEqual(["bot-2"]);

    // A failed archive rolls back cleanly and keeps bot-2 intact.
    const failDeps = makeDeps([accountB], {
      sessionRpc: vi.fn(async () => ({ ok: false as const, error: "Server busy" })),
    });
    const failed = await runParkedChatMutation(
      {
        account: accountB,
        spaceId: "space-b",
        kind: "bot",
        chatId: "bot-2",
        patch: { type: "remove", kind: "bot", chatId: "bot-2" },
        proc: "bots/archive",
        body: { botId: "bot-2" },
      },
      failDeps,
    );
    expect(failed).toEqual({ ok: false, error: "Server busy" });
    expect(failDeps.patchQueryData).not.toHaveBeenCalled();
  });

  it("isolates identical chat IDs across servers, handles rapid toggles, and waits before account switch", async () => {
    const accountB = makeAccount(SERVER_B, "user-b", "b@example.com");
    const accountC = makeAccount(SERVER_C, "user-c", "c@example.com");
    const spaceB = {
      id: "space-b",
      bots: [makeBot("same", "B Bot", { unread: true })],
      groups: [],
    };
    const spaceC = {
      id: "space-c",
      bots: [makeBot("same", "C Bot", { unread: true })],
      groups: [],
    };

    const gate = deferred<{ ok: true; data: undefined }>();
    const depsB = makeDeps([accountB, accountC], {
      sessionRpc: vi.fn(async () => gate.promise),
    });

    const first = runParkedChatMutation(
      {
        account: accountB,
        spaceId: "space-b",
        kind: "bot",
        chatId: "same",
        patch: { type: "update", kind: "bot", chatId: "same", update: { unread: false } },
        proc: "threads/markRead",
        body: { botId: "same" },
      },
      depsB,
    );

    // Waiting for account B blocks until the in-flight read-state write finishes.
    let settled = false;
    const waiting = waitForParkedAccountActions(accountB).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    // Applying B's override never affects C's bot with the same id.
    const overrides = new Map([[parkedChatKey(accountB, "bot", "same"), { unread: false }]]);
    expect(applyParkedChatOverrides(accountB, spaceB, overrides).bots[0]?.unread).toBe(false);
    expect(applyParkedChatOverrides(accountC, spaceC, overrides).bots[0]?.unread).toBe(true);

    gate.resolve({ ok: true, data: undefined });
    await expect(first).resolves.toEqual({ ok: true });
    await waiting;
    expect(settled).toBe(true);
    expect(typeof useParkedChatOverrides).toBe("function");
  });

  it("refreshes the active inbox if a parked account becomes active mid-flight and runs section mutations", async () => {
    const accountB = makeAccount(SERVER_B, "user-b", "b@example.com");
    let parkedList = [accountB];
    const write = deferred<{ ok: true; data: undefined }>();
    const deps = makeDeps(parkedList, {
      parkedAccounts: () => parkedList,
      isActiveAccount: (acct) => acct.apiBase === SERVER_B && acct.userId === "user-b",
      sessionRpc: vi.fn(async () => write.promise),
    });

    const pending = runParkedChatMutation(
      {
        account: accountB,
        spaceId: "space-b",
        kind: "bot",
        chatId: "bot-1",
        patch: { type: "update", kind: "bot", chatId: "bot-1", update: { pinned: true } },
        proc: "bots/update",
        body: { botId: "bot-1", pinned: true },
      },
      deps,
    );
    await vi.waitFor(() => expect(deps.sessionRpc).toHaveBeenCalledOnce());
    parkedList = [];
    write.resolve({ ok: true, data: undefined });
    await expect(pending).resolves.toEqual({ ok: true });
    expect(deps.notifyInboxChanged).toHaveBeenCalledOnce();

    // Section mutation targets the parked server and invalidates its query.
    const sectionDeps = makeDeps([accountB]);
    await expect(
      runParkedSectionMutation(
        {
          account: accountB,
          spaceId: "space-b",
          proc: "botSections/create",
          body: { botId: "bot-1", name: "Priority" },
        },
        sectionDeps,
      ),
    ).resolves.toEqual({ ok: true });
    expect(sectionDeps.invalidateQuery).toHaveBeenCalledWith(parkedInboxQueryKey(accountB));
  });
});
