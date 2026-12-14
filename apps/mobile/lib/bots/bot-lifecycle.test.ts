import type { Deferred } from "@autobots/core/test-async";
import { deferred } from "@autobots/core/test-async";
import { i18n } from "@lingui/core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { rpc, alert, removeFromSearchInbox, captureApiRequestContext } = vi.hoisted(() => ({
  rpc: vi.fn(),
  captureApiRequestContext: vi.fn(),
  alert: vi.fn(),
  removeFromSearchInbox: vi.fn(),
}));
const session = vi.hoisted(() => ({ generation: 2, account: undefined as number | undefined }));
vi.mock("../api/session", () => ({
  currentSessionGeneration: () => session.generation,
  currentSessionAccountGeneration: () => session.account ?? session.generation,
}));
vi.mock("../api/api", () => ({ rpc, captureApiRequestContext }));
vi.mock("../search/search-inbox", () => ({ removeFromSearchInbox }));
vi.mock("react-native", () => ({ Alert: { alert } }));
vi.mock("../api/user-error", () => ({ errorText: () => "Try again." }));

import {
  confirmDeleteBot,
  confirmDeleteGroup,
  deleteGroup,
  hasPendingBotDeletion,
  restoreArchivedBot,
  subscribeBotDeletion,
} from "./bot-lifecycle";

beforeEach(() => {
  i18n.load("en", {});
  i18n.activate("en");
  session.generation = 2;
  session.account = undefined;
  vi.resetAllMocks();
  rpc.mockResolvedValue([]);
  captureApiRequestContext.mockResolvedValue({
    apiBase: "https://example.test",
    headers: { "x-autobots-space-id": "space-a" },
  });
});
describe("archived bot lifecycle", () => {
  it("waits for restore and propagates failure instead of opening a writable chat", async () => {
    rpc.mockResolvedValueOnce({ ok: true });
    await restoreArchivedBot("bot-fixture");
    expect(rpc).toHaveBeenCalledWith("bots/restore", { botId: "bot-fixture" });
    rpc.mockRejectedValueOnce(new Error("offline"));
    await expect(restoreArchivedBot("bot-fixture")).rejects.toThrow("offline");
  });
  it("cancel never removes a bot, and both deletion choices are destructive", async () => {
    await confirmDeleteBot({ id: "bot-fixture", name: "Fixture" }, vi.fn());
    expect(rpc).toHaveBeenCalledExactlyOnceWith(
      "bots/removePreview",
      { botId: "bot-fixture" },
      expect.objectContaining({ skipSpaceAuthRecovery: true }),
    );
    const buttons = alert.mock.calls[0]![2];
    expect(buttons.map((button: { style: string }) => button.style)).toEqual([
      "cancel",
      "destructive",
      "destructive",
    ]);
  });
  it("shows progress while deleting and removes the row after success", async () => {
    const deleted = vi.fn();
    const progress = vi.fn(() => hasPendingBotDeletion());
    const unsubscribe = subscribeBotDeletion(progress);
    const removal = deferred<{ ok: true }>();
    rpc.mockResolvedValueOnce([]).mockReturnValueOnce(removal.promise);
    try {
      await confirmDeleteBot({ id: "bot-fixture", name: "Fixture" }, deleted);
      expect(progress).not.toHaveBeenCalled();
      alert.mock.calls[0]![2][1].onPress();
      expect(progress).toHaveReturnedWith(true);
      expect(deleted).not.toHaveBeenCalled();
      expect(removeFromSearchInbox).not.toHaveBeenCalled();

      removal.resolve({ ok: true });
      await removal.promise;
      expect(progress).toHaveLastReturnedWith(false);
    } finally {
      removal.resolve({ ok: true });
      unsubscribe();
    }
    expect(removeFromSearchInbox).toHaveBeenCalledWith("bot-fixture");
    expect(deleted).toHaveBeenCalledOnce();
  });
});

it.each(["succeeded", "failed"] as const)(
  "settles a deletion that %s for a reopened visit without asking again",
  async (outcome) => {
    const bot = { id: "bot-fixture", name: "Fixture" };
    const result = { ok: true, removedGroupIds: ["removed-group"] };
    const removal = deferred<typeof result>();
    const firstDeleted = vi.fn();
    const repeatedDeleted = vi.fn();
    const reopenedDeleted = vi.fn();
    const firstFinished = vi.fn();
    const reopenedFinished = vi.fn();
    let firstCurrent = true;
    const firstVisit = () => firstCurrent;
    rpc.mockResolvedValueOnce([]).mockReturnValueOnce(removal.promise);
    await confirmDeleteBot(bot, firstDeleted, firstVisit, undefined, firstFinished);
    alert.mock.calls[0]![2][1].onPress();
    expect(firstFinished).toHaveBeenCalledOnce();
    try {
      await confirmDeleteBot(bot, repeatedDeleted, firstVisit);
      firstCurrent = false;
      await confirmDeleteBot(bot, reopenedDeleted, () => true, undefined, reopenedFinished);
      expect(alert).toHaveBeenCalledOnce();
      expect(rpc.mock.calls.map(([procedure]) => procedure)).toEqual([
        "bots/removePreview",
        "bots/remove",
      ]);
      expect(hasPendingBotDeletion()).toBe(true);
      expect(reopenedFinished).toHaveBeenCalledOnce();
    } finally {
      if (outcome === "failed") removal.reject(new Error("offline"));
      else removal.resolve(result);
      await removal.promise.catch(() => undefined);
    }

    if (outcome === "failed") {
      expect(alert).toHaveBeenCalledTimes(2);
      expect(alert).toHaveBeenLastCalledWith("Could not delete bot", "Try again.");
      expect(firstDeleted).not.toHaveBeenCalled();
      expect(reopenedDeleted).not.toHaveBeenCalled();
    } else {
      expect(alert).toHaveBeenCalledOnce();
      expect(firstDeleted).toHaveBeenCalledExactlyOnceWith(result.removedGroupIds);
      expect(reopenedDeleted).toHaveBeenCalledExactlyOnceWith(result.removedGroupIds);
    }
    expect(firstFinished).toHaveBeenCalledOnce();
    expect(repeatedDeleted).not.toHaveBeenCalled();
    expect(reopenedFinished).toHaveBeenCalledOnce();
    expect(hasPendingBotDeletion()).toBe(false);
  },
);

it("joins a matching in-flight deletion after the same account rotates its token", async () => {
  const bot = { id: "bot-fixture", name: "Fixture" };
  const originalContext = {
    apiBase: "https://example.test",
    headers: { "x-autobots-space-id": "space-a" },
    sessionGeneration: 2,
  };
  const rotatedContext = { ...originalContext, sessionGeneration: 3 };
  const result = { ok: true, alreadyRemoved: true, removedGroupIds: ["removed-group"] };
  const removal = deferred<typeof result>();
  const firstDeleted = vi.fn();
  const rotatedDeleted = vi.fn();
  rpc.mockResolvedValueOnce([]).mockReturnValueOnce(removal.promise);
  await confirmDeleteBot(bot, firstDeleted, () => true, originalContext);
  alert.mock.lastCall?.[2][1].onPress();
  try {
    session.account = session.generation;
    session.generation += 1;
    expect(hasPendingBotDeletion()).toBe(true);
    await confirmDeleteBot(bot, rotatedDeleted, () => true, rotatedContext);
    expect(alert).toHaveBeenCalledOnce();
    expect(rpc.mock.calls.map(([procedure]) => procedure)).toEqual([
      "bots/removePreview",
      "bots/remove",
    ]);
  } finally {
    removal.resolve(result);
    await removal.promise;
  }
  expect(firstDeleted).not.toHaveBeenCalled();
  expect(rotatedDeleted).toHaveBeenCalledExactlyOnceWith(result.removedGroupIds, rotatedContext);
  expect(hasPendingBotDeletion()).toBe(false);
});

describe("group deletion", () => {
  it("asks with a named deletion title and retention message and removes nothing on cancel", () => {
    const confirmed = vi.fn();
    confirmDeleteGroup({ name: "Team" }, confirmed);
    const [title, message, buttons] = alert.mock.calls[0]!;
    expect([title, message]).toEqual(["Delete Team?", "Bots and their own chats stay."]);
    expect(
      buttons.map(({ text, style }: { text: string; style: string }) => [text, style]),
    ).toEqual([
      ["Cancel", "cancel"],
      ["Delete", "destructive"],
    ]);
    expect(confirmed).not.toHaveBeenCalled();
    buttons[1].onPress();
    expect(confirmed).toHaveBeenCalledOnce();
  });

  it("deletes through the caller's client and leaves search only once it succeeds", async () => {
    const send = vi.fn().mockResolvedValueOnce({ ok: true });
    await deleteGroup("group-fixture", send);
    expect(send).toHaveBeenCalledWith("groups/remove", { groupId: "group-fixture" });
    expect(removeFromSearchInbox).toHaveBeenCalledWith("group-fixture");

    send.mockRejectedValueOnce(new Error("offline"));
    await expect(deleteGroup("group-fixture", send)).rejects.toThrow("offline");
    expect(removeFromSearchInbox).toHaveBeenCalledOnce();
    expect(rpc).not.toHaveBeenCalled();
  });
});

it("keeps deletion bound to the archived bot's space through confirmation", async () => {
  const requestContext = {
    apiBase: "https://example.test",
    headers: { "x-autobots-space-id": "space-b" },
  };
  const deleted = vi.fn();
  rpc.mockResolvedValueOnce([]).mockResolvedValueOnce({ ok: true });
  await confirmDeleteBot({ id: "bot-b", name: "Bot" }, deleted, () => true, requestContext);
  await alert.mock.calls[0]![2][1].onPress();
  await Promise.resolve();
  expect(rpc).toHaveBeenCalledWith(
    "bots/remove",
    { botId: "bot-b", deleteMemories: false },
    {
      requestContext,
      skipSpaceAuthRecovery: true,
      timeoutMs: 120_000,
    },
  );
  expect(deleted).toHaveBeenCalledOnce();
  expect(rpc).toHaveBeenCalledWith(
    "bots/removePreview",
    { botId: "bot-b" },
    { requestContext, skipSpaceAuthRecovery: true },
  );
});

describe("bot deletion preview", () => {
  it.each([false, true])(
    "warns before an overlapping delete can affect more groups (first delete in flight=%s)",
    async (alreadyDeleting) => {
      const first = { id: "first-bot", name: "First" };
      const second = { id: "second-bot", name: "Second" };
      const groups = [{ id: "shared-group", name: "Shared group" }];
      const removal = deferred<{ ok: true }>();
      const chooseKeep = (dialog: number) => alert.mock.calls[dialog]![2][1].onPress();
      const removeCount = () =>
        rpc.mock.calls.filter(([method]) => method === "bots/remove").length;
      await confirmDeleteBot(first, vi.fn());
      try {
        if (alreadyDeleting) {
          rpc.mockReturnValueOnce(removal.promise);
          chooseKeep(0);
          rpc.mockResolvedValueOnce(groups);
          await confirmDeleteBot(second, vi.fn());
        } else {
          rpc.mockResolvedValueOnce(groups);
          await confirmDeleteBot(second, vi.fn());
          expect(alert.mock.lastCall?.[1]).toContain("Shared group");
          rpc.mockReturnValueOnce(removal.promise);
          chooseKeep(0);
          chooseKeep(1);
        }
        expect(removeCount()).toBe(1);
        expect(alert.mock.lastCall?.[1]).toContain("Groups left with fewer than two active bots");
        expect(alert.mock.lastCall?.[1]).not.toContain("Shared group");
        rpc.mockResolvedValueOnce({ ok: true });
        chooseKeep(alreadyDeleting ? 1 : 2);
        expect(removeCount()).toBe(2);
      } finally {
        removal.resolve({ ok: true });
        await removal.promise;
      }
    },
  );

  it.each([false, true])(
    "keeps a named preview for another Space (first delete in flight=%s)",
    async (alreadyDeleting) => {
      const first = { id: "first-bot", name: "First" };
      const second = { id: "second-bot", name: "Second" };
      const otherSpace = {
        apiBase: "https://example.test",
        headers: { "x-autobots-space-id": "space-b" },
      };
      const firstRemoval = deferred<{ ok: true }>();
      const chooseKeep = (dialog: number) => alert.mock.calls[dialog]![2][1].onPress();
      const startFirst = () => {
        rpc.mockReturnValueOnce(firstRemoval.promise);
        chooseKeep(0);
      };
      await confirmDeleteBot(first, vi.fn());
      try {
        if (alreadyDeleting) startFirst();
        rpc.mockResolvedValueOnce([{ id: "other-group", name: "Other group" }]);
        await confirmDeleteBot(second, vi.fn(), () => true, otherSpace);
        expect(alert.mock.lastCall?.[1]).toContain("The group Other group will be deleted");
        if (!alreadyDeleting) startFirst();

        rpc.mockResolvedValueOnce({ ok: true });
        chooseKeep(1);
        expect(alert).toHaveBeenCalledTimes(2);
        expect(rpc).toHaveBeenLastCalledWith(
          "bots/remove",
          { botId: second.id, deleteMemories: false },
          expect.objectContaining({ requestContext: otherSpace }),
        );
      } finally {
        firstRemoval.resolve({ ok: true });
        await firstRemoval.promise;
      }
    },
  );

  it.each([
    [
      [{ id: "g1", name: "Alpha" }],
      "The group Alpha will be deleted too, including its messages, files, and pages.",
    ],
    [
      [
        { id: "g1", name: "Alpha" },
        { id: "g2", name: "Beta" },
      ],
      "The groups Alpha, Beta will be deleted too, including their messages, files, and pages.",
    ],
  ])("names the affected groups before confirmation", async (groups, warning) => {
    rpc.mockResolvedValueOnce(groups);
    await confirmDeleteBot({ id: "bot-fixture", name: "Fixture" }, vi.fn());
    expect(alert.mock.calls[0]![1]).toContain(warning);
    expect(rpc).toHaveBeenCalledExactlyOnceWith(
      "bots/removePreview",
      { botId: "bot-fixture" },
      expect.objectContaining({ skipSpaceAuthRecovery: true }),
    );
  });

  it("leaves the description unchanged when no groups are removed", async () => {
    await confirmDeleteBot({ id: "bot-fixture", name: "Fixture" }, vi.fn());
    expect(alert.mock.calls[0]![1]).toBe(
      "Its conversation, files, and routines will be permanently deleted. What should happen to its memories?",
    );
  });

  it("warns in the affected Space after a timed-out deletion until a retry succeeds", async () => {
    const first = { id: "first-bot", name: "First" };
    const second = { id: "second-bot", name: "Second" };
    const warning = "Groups left with fewer than two active bots";
    const chooseKeep = () => alert.mock.lastCall?.[2][1].onPress();

    await confirmDeleteBot(first, vi.fn());
    rpc.mockRejectedValueOnce(
      Object.assign(new Error("Request timed out"), { name: "TimeoutError" }),
    );
    chooseKeep();
    await Promise.resolve();
    expect(hasPendingBotDeletion()).toBe(false);
    expect(alert).toHaveBeenLastCalledWith("Could not delete bot", "Try again.");

    const otherSpace = {
      apiBase: "https://example.test",
      headers: { "x-autobots-space-id": "space-b" },
    };
    await confirmDeleteBot(second, vi.fn(), () => true, otherSpace);
    expect(alert.mock.lastCall?.[1]).not.toContain(warning);
    await confirmDeleteBot(second, vi.fn());
    expect(alert.mock.lastCall?.[1]).toContain(warning);

    const deleted = vi.fn();
    await confirmDeleteBot(first, deleted);
    rpc.mockResolvedValueOnce({ ok: true });
    chooseKeep();
    await Promise.resolve();
    expect(deleted).toHaveBeenCalledOnce();
    await confirmDeleteBot(second, vi.fn());
    expect(alert.mock.lastCall?.[1]).not.toContain(warning);
  });

  it("waits for the preview before offering destructive choices", async () => {
    let held!: Deferred<unknown[]>;
    rpc.mockImplementationOnce(() => {
      held = deferred<unknown[]>();
      return held.promise;
    });
    const pending = confirmDeleteBot({ id: "bot-fixture", name: "Fixture" }, vi.fn());
    expect(alert).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledOnce());
    held.resolve([]);
    await pending;
    expect(alert).toHaveBeenCalledOnce();
    expect(rpc).toHaveBeenCalledOnce();
  });

  it("warns about groups if the preview fails and keeps both memory choices", async () => {
    rpc.mockRejectedValueOnce(new Error("offline"));
    const deleted = vi.fn();
    await confirmDeleteBot({ id: "bot-fixture", name: "Fixture" }, deleted);
    expect(alert.mock.calls[0]![1]).toContain(
      "Groups left with fewer than two active bots are deleted too, including their messages, files, and pages.",
    );
    alert.mock.calls[0]![2][2].onPress();
    await vi.waitFor(() => expect(deleted).toHaveBeenCalledOnce());
    expect(rpc).toHaveBeenLastCalledWith(
      "bots/remove",
      {
        botId: "bot-fixture",
        deleteMemories: true,
      },
      expect.objectContaining({ skipSpaceAuthRecovery: true }),
    );
  });

  it.each([false, true])(
    "does not open a late preview after leaving the screen (failure=%s)",
    async (fails) => {
      let finish!: () => void;
      rpc.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finish = () => (fails ? reject(new Error("offline")) : resolve([]));
          }),
      );
      let current = true;
      const pending = confirmDeleteBot(
        { id: "bot-fixture", name: "Fixture" },
        vi.fn(),
        () => current,
      );
      await vi.waitFor(() => expect(rpc).toHaveBeenCalledOnce());
      current = false;
      finish();
      await pending;
      expect(alert).not.toHaveBeenCalled();
    },
  );
});

it.each(["cancel", "dismiss", "success", "failure", "stale"] as const)(
  "releases the confirmation guard on %s",
  async (outcome) => {
    const finished = vi.fn();
    await confirmDeleteBot(
      { id: "fixture", name: "Fixture" },
      vi.fn(),
      () => outcome !== "stale",
      undefined,
      finished,
    );
    if (outcome === "cancel") alert.mock.calls[0]![2][0].onPress();
    else if (outcome === "dismiss") alert.mock.calls[0]![3].onDismiss();
    else if (outcome === "success" || outcome === "failure") {
      if (outcome === "failure") rpc.mockRejectedValueOnce(new Error("offline"));
      alert.mock.calls[0]![2][1].onPress();
    }
    await vi.waitFor(() => expect(finished).toHaveBeenCalledOnce());
    expect(hasPendingBotDeletion()).toBe(false);
  },
);

it("pins default preview and deletion to the initial Space despite selection changes", async () => {
  const context = {
    apiBase: "https://example.test",
    headers: { "x-autobots-space-id": "space-a" },
  };
  captureApiRequestContext.mockResolvedValueOnce(context);
  let finish!: Deferred<unknown[]>;
  rpc.mockImplementationOnce(() => {
    finish = deferred<unknown[]>();
    return finish.promise;
  });
  const pending = confirmDeleteBot({ id: "fixture", name: "Fixture" }, vi.fn());
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledOnce());
  captureApiRequestContext.mockResolvedValue({
    ...context,
    headers: { "x-autobots-space-id": "space-b" },
  });
  finish.resolve([]);
  await pending;
  alert.mock.calls[0]![2][1].onPress();
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));
  expect(captureApiRequestContext).toHaveBeenCalledOnce();
  expect(rpc.mock.calls.every((call) => call[2]?.requestContext === context)).toBe(true);
});

it("does not offer deletion when initial context capture fails", async () => {
  captureApiRequestContext.mockRejectedValueOnce(new Error("session changed"));
  const finished = vi.fn();
  await confirmDeleteBot(
    { id: "fixture", name: "Fixture" },
    vi.fn(),
    () => true,
    undefined,
    finished,
  );
  expect(rpc).not.toHaveBeenCalled();
  expect(finished).toHaveBeenCalledOnce();
  expect(alert.mock.calls.some((call) => call[0] === "Delete Fixture?")).toBe(false);
});

it.each(["failed", "changed"] as const)(
  "reports actual removed groups when the preview %s",
  async (preview) => {
    const deleted = vi.fn();
    if (preview === "failed") rpc.mockRejectedValueOnce(new Error("offline"));
    else rpc.mockResolvedValueOnce([{ id: "retained-group", name: "Retained" }]);
    rpc.mockResolvedValueOnce({ ok: true, removedGroupIds: ["actually-removed"] });
    await confirmDeleteBot({ id: "fixture", name: "Fixture" }, deleted);
    alert.mock.calls[0]![2][1].onPress();
    await vi.waitFor(() => expect(deleted).toHaveBeenCalledWith(["actually-removed"]));
  },
);

it("does not treat an old server's preview as a deletion result", async () => {
  const deleted = vi.fn();
  rpc.mockResolvedValueOnce([{ id: "preview-group", name: "Preview" }]);
  rpc.mockResolvedValueOnce({ ok: true });
  await confirmDeleteBot({ id: "fixture", name: "Fixture" }, deleted);
  alert.mock.calls[0]![2][1].onPress();
  await vi.waitFor(() => expect(deleted).toHaveBeenCalledWith([]));
});

it("does not open deletion confirmation for a replaced session", async () => {
  captureApiRequestContext.mockResolvedValue({
    apiBase: "https://example.test",
    headers: {},
    sessionGeneration: 1,
  });
  const finished = vi.fn();
  await confirmDeleteBot(
    { id: "bot-fixture", name: "Fixture" },
    vi.fn(),
    () => true,
    undefined,
    finished,
  );
  expect(alert).not.toHaveBeenCalled();
  expect(finished).toHaveBeenCalledOnce();
});

it("does not update a replacement session after deletion completes", async () => {
  captureApiRequestContext.mockResolvedValue({
    apiBase: "https://example.test",
    headers: {},
    sessionGeneration: 2,
  });
  let pending!: Deferred<unknown>;
  rpc.mockResolvedValueOnce([]).mockImplementationOnce(() => {
    pending = deferred<unknown>();
    return pending.promise;
  });
  const deleted = vi.fn();
  await confirmDeleteBot({ id: "bot-fixture", name: "Fixture" }, deleted);
  alert.mock.calls[0]![2][1].onPress();
  session.generation = 3;
  pending.resolve({ ok: true, removedGroupIds: [] });
  await Promise.resolve();
  expect(deleted).not.toHaveBeenCalled();
  expect(removeFromSearchInbox).not.toHaveBeenCalled();
});

it("passes pinned recovery context when another request already removed the bot", async () => {
  const context = { apiBase: "https://example.test", headers: {}, sessionGeneration: 2 };
  captureApiRequestContext.mockResolvedValue(context);
  rpc
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce({ ok: true, removedGroupIds: [], alreadyRemoved: true });
  const deleted = vi.fn();
  await confirmDeleteBot({ id: "bot-fixture", name: "Fixture" }, deleted);
  alert.mock.calls[0]![2][1].onPress();
  await Promise.resolve();
  expect(deleted).toHaveBeenCalledWith([], context);
});
