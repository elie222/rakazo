import type { SpaceBot } from "@rakazo/contracts";
import { field, modelGraph } from "@rakazo/core/node/test-model";
import { describe, expect, it } from "vitest";
import type { MobileBot, MobileSpace } from "../api/mobile-types";
import { accountKey } from "../preferences/all-accounts";
import type { ActiveInboxSnapshot, ParkedInboxSnapshot } from "./inbox-cache";
import { createInboxCacheStore } from "./inbox-cache";

const SERVER_A = "https://server-a.example.com";
const SERVER_B = "https://server-b.example.com";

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

function makeSpaceBot(id: string, name: string, spaceId: string, pinned = false): SpaceBot {
  return {
    id,
    spaceId,
    name,
    title: name,
    color: "gray",
    notifyOnFinish: true,
    pinned,
    status: "idle",
    sectionId: null,
    parentBotId: null,
    conversationMode: "private",
    unread: false,
    preview: "",
    runErrorId: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function makeSpace(id: string, name: string, bots: SpaceBot[]): MobileSpace {
  return {
    id,
    name,
    isDefault: id === "space-1",
    hasContent: bots.length > 0,
    bots,
    groups: [],
    botSections: [],
    externalConversations: [],
  };
}

function makeActive(
  apiBase: string,
  userId: string,
  spaceId: string,
  bots: MobileBot[],
  savedAt = 1000,
): ActiveInboxSnapshot {
  return {
    apiBase,
    userId,
    spaceId,
    bots,
    groups: [],
    botSections: [],
    spaces: [
      makeSpace(
        spaceId,
        "Personal",
        bots.map((bot) => makeSpaceBot(bot.id, bot.name, spaceId, bot.pinned)),
      ),
    ],
    me: { userId, spaceId, name: `User ${userId}` },
    savedAt,
  };
}

function makeParked(id: string, bots: MobileBot[], savedAt = 1000): ParkedInboxSnapshot {
  return { id, name: "Personal", bots, groups: [], botSections: [], savedAt };
}

describe("inbox-cache", () => {
  it("hydrates from cache, upgrades to live with structural retention, and never lets disk overwrite live", () => {
    const store = createInboxCacheStore();
    const key = accountKey({ apiBase: SERVER_A, userId: "user-1" });
    const bot = makeBot("b1", "Helper", { pinned: true });
    const diskEpoch = store.epoch(key);

    expect(
      store.hydrate(key, diskEpoch, { active: makeActive(SERVER_A, "user-1", "space-1", [bot]) }),
    ).toBe(true);
    expect(store.get(key)).toMatchObject({ source: "cached", syncing: false });
    // Active snapshot also seeds the parked snapshot so switching away has zero loading state.
    expect(store.get(key).parked?.bots).toEqual([bot]);

    const syncEpoch = store.syncStart(key);
    expect(store.get(key).syncing).toBe(true);
    // Starting sync never clears cached data.
    expect(store.get(key).source).toBe("cached");

    const liveBot = makeBot("b1", "Helper", { pinned: true });
    expect(
      store.commitLive(key, syncEpoch, {
        active: makeActive(SERVER_A, "user-1", "space-1", [liveBot], 2000),
      }),
    ).toBe(true);
    expect(store.get(key)).toMatchObject({ source: "live", syncing: false });
    // Unchanged bot keeps its object reference via retainInboxValue.
    expect(store.get(key).active?.bots[0]).toBe(bot);

    // Late disk hydration arriving after live commit is ignored.
    const olderBot = makeBot("b1", "Stale Name");
    expect(
      store.hydrate(key, diskEpoch, {
        active: makeActive(SERVER_A, "user-1", "space-1", [olderBot]),
      }),
    ).toBe(false);
    expect(store.get(key).active?.bots[0]?.name).toBe("Helper");
  });

  it("fences out in-flight syncs and hydrations when an account is forgotten or its server is removed", () => {
    const store = createInboxCacheStore();
    const keyA = accountKey({ apiBase: SERVER_A, userId: "user-a" });
    const keyB = accountKey({ apiBase: SERVER_B, userId: "user-b" });

    const epochA = store.syncStart(keyA);
    const epochB = store.syncStart(keyB);
    store.commitLive(keyB, epochB, {
      parked: makeParked("space-b", [makeBot("b2", "Beta")]),
    });

    // Account A signs out while its sync is still in flight.
    store.forgetAccount(SERVER_A, "user-a");
    expect(store.epoch(keyA)).toBe(epochA + 1);
    expect(store.get(keyA)).toMatchObject({ source: "empty", active: null, parked: null });

    // Stale response for Account A is rejected; Account B stays untouched.
    expect(
      store.commitLive(keyA, epochA, {
        active: makeActive(SERVER_A, "user-a", "space-a", [makeBot("b1", "Alpha")]),
      }),
    ).toBe(false);
    expect(
      store.hydrate(keyA, epochA, {
        parked: makeParked("space-a", [makeBot("b1", "Alpha")]),
      }),
    ).toBe(false);
    expect(store.get(keyA).source).toBe("empty");
    expect(store.get(keyB).parked?.bots[0]?.name).toBe("Beta");

    // Removing Server B wipes Server B and bumps its epoch.
    store.forgetServer(SERVER_B);
    expect(store.get(keyB)).toMatchObject({ source: "empty", active: null, parked: null });
    expect(store.epoch(keyB)).toBe(epochB + 1);
  });

  it("preserves cached/live state on transient sync failures without regressing to empty", () => {
    const store = createInboxCacheStore();
    const key = accountKey({ apiBase: SERVER_A, userId: "user-1" });
    const epoch = store.epoch(key);

    store.hydrate(key, epoch, {
      parked: makeParked("space-1", [makeBot("b1", "Atlas")]),
    });
    store.syncStart(key, epoch);
    store.syncFail(key, epoch);

    expect(store.get(key)).toMatchObject({ source: "cached", syncing: false });
    expect(store.get(key).parked?.bots[0]?.name).toBe("Atlas");
  });

  it("bootstraps an active inbox from a parked snapshot or another cached space without cross-space leaks", () => {
    const store = createInboxCacheStore();
    const keyB = accountKey({ apiBase: SERVER_B, userId: "user-b" });
    const parkedBot = makeBot("b-parked", "Harbor", { pinned: true });
    store.commitLive(keyB, store.epoch(keyB), {
      parked: makeParked("space-b", [parkedBot], 5000),
    });

    // Switching from parked -> active bootstraps immediately for matching space.
    const bootstrap = store.getActiveForBootstrap(SERVER_B, "user-b", "space-b");
    expect(bootstrap?.spaceId).toBe("space-b");
    expect(bootstrap?.bots).toEqual([parkedBot]);
    // Requesting an unknown space never leaks space-b's bots into it.
    expect(store.getActiveForBootstrap(SERVER_B, "user-b", "space-other")).toBeNull();

    // Switching between two spaces inside an active account's cached spaces list works immediately.
    const keyA = accountKey({ apiBase: SERVER_A, userId: "user-a" });
    const workBot = makeSpaceBot("b-work", "Work Bot", "space-work");
    const activeA = makeActive(SERVER_A, "user-a", "space-1", [makeBot("b-home", "Home Bot")]);
    activeA.spaces.push(makeSpace("space-work", "Work", [workBot]));
    store.commitLive(keyA, store.epoch(keyA), { active: activeA });

    const workBootstrap = store.getActiveForBootstrap(SERVER_A, "user-a", "space-work");
    expect(workBootstrap?.spaceId).toBe("space-work");
    expect(workBootstrap?.spaces.find((s) => s.id === "space-work")?.bots).toEqual([workBot]);
  });

  it("patches confirmed chat updates and removals across active and parked snapshots without reviving forgotten accounts", () => {
    const store = createInboxCacheStore();
    const key = accountKey({ apiBase: SERVER_A, userId: "user-1" });
    const bot = makeBot("b1", "Helper", { pinned: false, unread: true });
    const bot2 = makeBot("b2", "Keeper", { pinned: false });
    store.commitLive(key, store.epoch(key), {
      active: makeActive(SERVER_A, "user-1", "space-1", [bot, bot2]),
    });

    expect(
      store.patchAccountChat(
        { apiBase: SERVER_A, userId: "user-1" },
        { type: "update", kind: "bot", chatId: "b1", update: { pinned: true, unread: false } },
      ),
    ).toBe(true);
    expect(store.get(key).parked?.bots[0]).toMatchObject({ pinned: true, unread: false });
    expect(store.get(key).active?.bots[0]).toMatchObject({ pinned: true, unread: false });
    expect(store.get(key).active?.spaces[0]?.bots[0]).toMatchObject({
      pinned: true,
      unread: false,
    });

    expect(
      store.patchAccountChat(
        { apiBase: SERVER_A, userId: "user-1" },
        { type: "remove", kind: "bot", chatId: "b1" },
      ),
    ).toBe(true);
    expect(store.get(key).parked?.bots.map((b) => b.id)).toEqual(["b2"]);
    expect(store.get(key).active?.bots.map((b) => b.id)).toEqual(["b2"]);
    expect(store.get(key).active?.spaces[0]?.bots.map((b) => b.id)).toEqual(["b2"]);

    store.forgetAccount(SERVER_A, "user-1");
    expect(
      store.patchAccountChat(
        { apiBase: SERVER_A, userId: "user-1" },
        { type: "update", kind: "bot", chatId: "b2", update: { pinned: true } },
      ),
    ).toBe(false);
    expect(store.get(key).source).toBe("empty");
  });
});

it("matches late disk and live completions across sign-out (NoSignedOutDataInMemory, NoStaleOverwrite)", async () => {
  const { initial, follow } = await modelGraph("inbox-cache", { Accounts: "{1}" });
  for (const race of [
    ["CommitLive(1)", "CommitHydrate(1)"],
    ["SignOutAccount(1)", "CommitLive(1)", "CommitHydrate(1)"],
    ["CommitHydrate(1)", "SignOutAccount(1)", "CommitLive(1)"],
    ["CommitLive(1)", "SignOutAccount(1)", "CommitHydrate(1)"],
  ]) {
    const store = createInboxCacheStore();
    const key = accountKey({ apiBase: SERVER_A, userId: "user-a" });
    const diskEpoch = store.epoch(key);
    const liveEpoch = store.syncStart(key);
    let step = follow(initial(), "StartHydrate(1)", "StartSync(1)");
    for (const action of race) {
      step = follow(step, action);
      if (action === "SignOutAccount(1)") store.forgetAccount(SERVER_A, "user-a");
      if (action === "CommitHydrate(1)")
        store.hydrate(key, diskEpoch, { parked: makeParked("space", [makeBot("a", "Disk")]) });
      if (action === "CommitLive(1)")
        store.commitLive(key, liveEpoch, { parked: makeParked("space", [makeBot("a", "Live")]) });
      const source = field(step.state.memSource, 1);
      expect(store.get(key).source, action).toBe(source);
      expect(store.get(key).parked?.bots[0]?.name, action).toBe(
        source === "empty" ? undefined : source === "live" ? "Live" : "Disk",
      );
    }
  }
});
