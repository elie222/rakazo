import { deferred } from "@rakazo/core/test-async";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MobileBot, MobileGroup } from "../api/mobile-types";
import type { ParkedAccount } from "../api/server-sessions";
import { accountKey } from "../preferences/all-accounts";
import type { AccountChat, AccountPinned } from "./parked-pins";
import {
  applyParkedPins,
  buildUnifiedAccountRows,
  listRowKey,
  parkedInboxChats,
  parkedInboxQueryKey,
  parkedPinKey,
  resetParkedPinsForTest,
  setParkedChatPinned,
  updateSpaceChatPin,
  waitForParkedAccountPins,
} from "./parked-pins";

const accountB: ParkedAccount = {
  apiBase: "https://server-b.example.com",
  userId: "user-1",
  email: "one@example.com",
  headers: { "x-custom": "b" },
  leftAt: 1000,
};

const accountC: ParkedAccount = {
  apiBase: "https://server-c.example.com",
  userId: "user-1",
  email: "one@example.com",
  headers: { "x-custom": "c" },
  leftAt: 2000,
};

const sameServerOtherUser: ParkedAccount = {
  apiBase: "https://server-b.example.com",
  userId: "user-2",
  email: "two@example.com",
  headers: { "x-custom": "b" },
  leftAt: 3000,
};

function makeBot(id: string, pinned = false): MobileBot {
  return {
    id,
    name: `Bot ${id}`,
    preview: "",
    color: "gray",
    computerMode: "team",
    notifyOnFinish: true,
    threadId: `thread-${id}`,
    pinned,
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
  };
}

function makeGroup(id: string, pinned = false): MobileGroup {
  return {
    id,
    name: `Group ${id}`,
    members: [],
    preview: "",
    pinned,
    sectionId: null,
    archivedAt: null,
    unread: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

beforeEach(() => {
  resetParkedPinsForTest();
});

describe("parked-pins", () => {
  it("isolates optimistic pins across servers and accounts that share the same bot or group id", () => {
    const spaceB = { bots: [makeBot("shared-id", false)], groups: [makeGroup("shared-g", false)] };
    const spaceC = { bots: [makeBot("shared-id", false)], groups: [makeGroup("shared-g", false)] };
    const spaceB2 = { bots: [makeBot("shared-id", false)], groups: [] };

    const overrides = new Map<string, boolean>([
      [parkedPinKey(accountB, "bot", "shared-id"), true],
      [parkedPinKey(accountB, "group", "shared-g"), true],
    ]);

    expect(applyParkedPins(accountB, spaceB, overrides).bots[0]?.pinned).toBe(true);
    expect(applyParkedPins(accountB, spaceB, overrides).groups[0]?.pinned).toBe(true);
    expect(applyParkedPins(accountC, spaceC, overrides)).toBe(spaceC);
    expect(applyParkedPins(sameServerOtherUser, spaceB2, overrides)).toBe(spaceB2);
  });

  it("cancels stale fetches before updating the cache and invalidating on success", async () => {
    const order: string[] = [];
    const write = deferred<{ ok: true }>();
    let cached: { bots: MobileBot[]; groups: MobileGroup[] } = {
      bots: [makeBot("bot-1", false)],
      groups: [],
    };
    const deps = {
      loadServerSession: vi.fn(async () => ({
        ok: true as const,
        value: { token: "tok-b", spaceId: "space-b", organizationSpaces: {} },
      })),
      parkedAccounts: () => [accountB],
      serverFor: (account: ParkedAccount) => ({
        apiBase: account.apiBase,
        headers: account.headers,
      }),
      updateSessionChatPin: vi.fn(async () => write.promise),
      isActiveAccount: () => false,
      cancelQuery: vi.fn(async () => {
        order.push("cancel");
      }),
      updateQueryData: vi.fn((_key, kind, chatId, pinned) => {
        order.push(`update:${kind}:${chatId}:${pinned}`);
        cached = updateSpaceChatPin(cached, kind, chatId, pinned)!;
      }),
      invalidateQuery: vi.fn(async () => {
        order.push("invalidate");
      }),
      notifyInboxChanged: vi.fn(),
    };

    const pending = setParkedChatPinned(
      { account: accountB, spaceId: "space-b", kind: "bot", chatId: "bot-1", pinned: true },
      deps,
    );

    // Even if a stale refresh returns pinned: false while the write is in flight, optimistic state holds.
    write.resolve({ ok: true });
    await expect(pending).resolves.toEqual({ ok: true });

    expect(deps.updateSessionChatPin).toHaveBeenCalledWith(
      { apiBase: accountB.apiBase, headers: accountB.headers, token: "tok-b" },
      "space-b",
      "bot",
      "bot-1",
      true,
    );
    expect(deps.cancelQuery).toHaveBeenCalledWith(parkedInboxQueryKey(accountB));
    expect(order).toEqual(["cancel", "update:bot:bot-1:true", "invalidate"]);
    expect(cached.bots[0]?.pinned).toBe(true);
    expect(deps.notifyInboxChanged).not.toHaveBeenCalled();
  });

  it("serializes rapid pin/unpin toggles and rolls back to the last confirmed server state on failure", async () => {
    const first = deferred<{ ok: true }>();
    const second = deferred<{ ok: false; error: string }>();
    const sent: boolean[] = [];
    let cached = { bots: [makeBot("bot-1", false)], groups: [] };

    const deps = {
      loadServerSession: vi.fn(async () => ({
        ok: true as const,
        value: { token: "tok-b", spaceId: "space-b", organizationSpaces: {} },
      })),
      parkedAccounts: () => [accountB],
      serverFor: (account: ParkedAccount) => ({
        apiBase: account.apiBase,
        headers: account.headers,
      }),
      updateSessionChatPin: vi.fn(async (_rec, _space, _kind, _id, pinned: boolean) => {
        sent.push(pinned);
        return pinned ? first.promise : second.promise;
      }),
      isActiveAccount: () => false,
      cancelQuery: vi.fn(async () => undefined),
      updateQueryData: vi.fn((_key, kind, chatId, pinned) => {
        cached = updateSpaceChatPin(cached, kind, chatId, pinned)!;
      }),
      invalidateQuery: vi.fn(async () => undefined),
      notifyInboxChanged: vi.fn(),
    };

    const p1 = setParkedChatPinned(
      { account: accountB, spaceId: "space-b", kind: "bot", chatId: "bot-1", pinned: true },
      deps,
    );
    const p2 = setParkedChatPinned(
      { account: accountB, spaceId: "space-b", kind: "bot", chatId: "bot-1", pinned: false },
      deps,
    );

    // Second write must wait for the first to finish before hitting the server.
    await vi.waitFor(() => expect(sent).toEqual([true]));
    first.resolve({ ok: true });
    await expect(p1).resolves.toEqual({ ok: true });
    await vi.waitFor(() => expect(sent).toEqual([true, false]));

    second.resolve({ ok: false, error: "Server busy" });
    await expect(p2).resolves.toEqual({ ok: false, error: "Server busy" });
    // First write succeeded, second failed: cache keeps the confirmed pinned: true state.
    expect(cached.bots[0]?.pinned).toBe(true);
  });

  it("waits only for the target account's in-flight pins and notifies active inbox if switched mid-flight", async () => {
    const writeB = deferred<{ ok: true }>();
    const writeC = deferred<{ ok: true }>();
    let parkedList = [accountB, accountC];
    let activeAccount: ParkedAccount | null = null;
    const notifyInboxChanged = vi.fn();

    const makeDeps = (write: typeof writeB) => ({
      loadServerSession: vi.fn(async () => ({
        ok: true as const,
        value: { token: "tok", spaceId: "space-1", organizationSpaces: {} },
      })),
      parkedAccounts: () => parkedList,
      serverFor: (account: ParkedAccount) => ({
        apiBase: account.apiBase,
        headers: account.headers,
      }),
      updateSessionChatPin: vi.fn(async () => write.promise),
      isActiveAccount: (account: Pick<ParkedAccount, "apiBase" | "userId">) =>
        activeAccount?.apiBase === account.apiBase && activeAccount?.userId === account.userId,
      cancelQuery: vi.fn(async () => undefined),
      updateQueryData: vi.fn(),
      invalidateQuery: vi.fn(async () => undefined),
      notifyInboxChanged,
    });

    const depsB = makeDeps(writeB);
    const depsC = makeDeps(writeC);
    const pB = setParkedChatPinned(
      { account: accountB, spaceId: "space-1", kind: "bot", chatId: "b1", pinned: true },
      depsB,
    );
    const pC = setParkedChatPinned(
      { account: accountC, spaceId: "space-1", kind: "bot", chatId: "b1", pinned: true },
      depsC,
    );

    await vi.waitFor(() => expect(depsB.updateSessionChatPin).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(depsC.updateSessionChatPin).toHaveBeenCalledTimes(1));

    let waitedB = false;
    const waitB = waitForParkedAccountPins(accountB).then(() => {
      waitedB = true;
    });
    await Promise.resolve();
    expect(waitedB).toBe(false);

    // Account B becomes active while its pin RPC is finishing; C is still pending.
    parkedList = [accountC];
    activeAccount = accountB;
    writeB.resolve({ ok: true });
    await expect(pB).resolves.toEqual({ ok: true });
    await waitB;

    expect(waitedB).toBe(true);
    expect(notifyInboxChanged).toHaveBeenCalledTimes(1);

    writeC.resolve({ ok: true });
    await pC;
  });

  it("places each server's pinned avatars atop its own section without duplicating or mixing, and hides them on collapse", () => {
    const activeBot = makeBot("same-id", true);
    const spaceB = {
      id: "space-b",
      bots: [makeBot("same-id", true), makeBot("b-recent", false)],
      groups: [],
    };
    const spaceC = {
      id: "space-c",
      bots: [],
      groups: [makeGroup("g-only-pin", true)],
    };
    const splitB = parkedInboxChats(spaceB, 0);
    const splitC = parkedInboxChats(spaceC, 0);
    const keyA = accountKey({ apiBase: "https://server-a.example.com", userId: "user-a" });
    const keyB = accountKey(accountB);
    const keyC = accountKey(accountC);

    // Put parked server B first (reordered) to verify pinned avatars stay under their own server heading.
    const ordered = [
      {
        kind: "parked" as const,
        key: keyB,
        account: accountB,
        title: { server: "server-b.example.com", email: undefined },
        space: spaceB,
        pinned: splitB.pinned,
        chats: splitB.chats,
        totalCount: splitB.pinned.length + splitB.chats.length,
        status: null,
      },
      {
        kind: "active" as const,
        key: keyA,
        title: { server: "server-a.example.com", email: undefined },
      },
      {
        kind: "parked" as const,
        key: keyC,
        account: accountC,
        title: { server: "server-c.example.com", email: undefined },
        space: spaceC,
        pinned: splitC.pinned,
        chats: splitC.chats,
        totalCount: splitC.pinned.length + splitC.chats.length,
        status: null,
      },
    ];

    const rows = buildUnifiedAccountRows({
      ordered,
      collapsed: new Set(),
      canPersistOrder: true,
      activeRows: [{ type: "pinned", chats: [{ kind: "bot", bot: activeBot }] }],
      activeChatCount: 1,
    });

    // Collision-free row keys even with identical bot id "same-id" across active and parked servers.
    const keys = rows.map(listRowKey);
    expect(new Set(keys).size).toBe(keys.length);
    expect(rows.map((row) => row.type)).toEqual([
      "accountTitle",
      "accountPinned",
      "accountChat",
      "accountTitle",
      "pinned",
      "accountEnd",
      "accountTitle",
      "accountPinned",
    ]);
    expect((rows[1] as AccountPinned).chats).toMatchObject([
      { kind: "bot", bot: { id: "same-id" } },
    ]);
    expect((rows[2] as AccountChat).chat).toMatchObject({ type: "bot", bot: { id: "b-recent" } });
    expect((rows[7] as AccountPinned).chats).toMatchObject([
      { kind: "group", group: { id: "g-only-pin" } },
    ]);

    // Collapsing parked accounts hides both pinned avatars and chats and reports combined count.
    const collapsed = buildUnifiedAccountRows({
      ordered,
      collapsed: new Set([keyB, keyC]),
      canPersistOrder: true,
      activeRows: [{ type: "pinned", chats: [{ kind: "bot", bot: activeBot }] }],
      activeChatCount: 1,
    });
    expect(collapsed.map((row) => row.type)).toEqual([
      "accountTitle",
      "accountTitle",
      "pinned",
      "accountEnd",
      "accountTitle",
    ]);
    expect(collapsed[0]).toMatchObject({ type: "accountTitle", collapsed: true, count: 2 });
    expect(collapsed[4]).toMatchObject({ type: "accountTitle", collapsed: true, count: 1 });
  });
});
