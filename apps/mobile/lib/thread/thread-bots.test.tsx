// @vitest-environment ctrl-dom

import { deferred } from "@rakazo/core/test-async";
import { QueryObserver } from "@tanstack/react-query";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rpc } from "../api/api";
import type { MobileBot, MobileGroup } from "../api/mobile-types";
import { loadSavedInbox } from "../inbox/saved-chats";
import { queryClient } from "../query/query";
import { useThreadBots } from "./thread-bots";

const router = vi.hoisted(() => ({ setParams: vi.fn() }));
vi.mock("expo-router", () => ({ useRouter: () => router }));
vi.mock("../api/api", () => ({ rpc: vi.fn() }));
vi.mock("../inbox/saved-chats", () => ({ loadSavedInbox: vi.fn(async () => null) }));
vi.mock("../query/query", async () => {
  const { QueryClient } = await import("@tanstack/react-query");
  return { queryClient: new QueryClient(), rpcQuery: (proc: string) => ({ queryKey: [proc] }) };
});

const group = (id: string, name: string) => ({ id, name }) as MobileGroup;

describe("thread roster refresh", () => {
  let root: Root;
  let state: ReturnType<typeof useThreadBots>;
  const activeBotId = { current: undefined as string | undefined };
  function Thread(props: { groupId?: string; botId?: string; name?: string }) {
    activeBotId.current = props.botId;
    state = useThreadBots({ ...props, activeBotId });
    return null;
  }
  async function render(props = { groupId: "group-1", name: "Old name" }) {
    await act(async () => root.render(createElement(Thread, props)));
  }
  beforeEach(() => {
    vi.clearAllMocks();
    queryClient.clear();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    root = createRoot(document.createElement("div"));
    vi.mocked(rpc).mockImplementation(async () => []);
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  it.each([{ botId: "bot-1" }, { groupId: "group-1" }])(
    "refreshes only bots for live updates in %j",
    async (target) => {
      await act(async () => root.render(createElement(Thread, target)));
      vi.mocked(rpc).mockClear();
      await act(async () => {
        await state.refreshMentionBots();
        await state.refreshMentionBots();
      });
      expect(vi.mocked(rpc).mock.calls.map(([method]) => method)).toEqual([
        "bots/list",
        "bots/list",
      ]);
    },
  );

  it("reads the archived names before a bot leaves the roster", async () => {
    const lee = { id: "lee", name: "Lee" } as MobileBot;
    const west = { id: "west", name: "Lee West" } as MobileBot;
    let active = [lee, west];
    vi.mocked(rpc).mockImplementation(async () => active);
    const answers = [Promise.resolve<MobileBot[]>([])];
    const read = vi.fn(() => answers.at(-1)!);
    const observer = new QueryObserver(queryClient, {
      queryKey: ["bots/listArchived"],
      queryFn: read,
      retry: false,
    });
    const stop = observer.subscribe(() => undefined);
    await act(async () => root.render(createElement(Thread, { botId: "lee" })));
    await act(async () => state.refreshMentionBots());
    await act(async () => state.refreshMentionBots());
    expect(read).toHaveBeenCalledTimes(1);

    active = [lee];
    read.mockRejectedValueOnce(new Error("offline"));
    await act(async () => state.refreshMentionBots());
    expect(read).toHaveBeenCalledTimes(2);
    expect(state.mentionBots).toEqual([lee, west]);

    const archived = deferred<MobileBot[]>();
    answers.push(archived.promise);
    let refresh: Promise<void> | undefined;
    await act(async () => {
      refresh = state.refreshMentionBots();
    });
    expect(read).toHaveBeenCalledTimes(3);
    expect(state.mentionBots).toEqual([lee, west]);
    await act(async () => {
      archived.resolve([west]);
      await refresh;
    });
    expect(observer.getCurrentResult().data).toEqual([west]);
    expect(state.mentionBots).toEqual([lee]);
    stop();
  });

  it("starts from the roster the last chat loaded and keeps it when the refresh matches", async () => {
    const bots = [{ id: "bot-1", name: "Bot" }] as MobileBot[];
    vi.mocked(rpc).mockImplementation(async (method) =>
      method === "bots/list" ? structuredClone(bots) : [],
    );
    await act(async () => root.render(createElement(Thread, { botId: "bot-1" })));
    await act(async () => {
      await state.refreshMentionBots();
    });
    act(() => root.unmount());
    root = createRoot(document.createElement("div"));

    await act(async () => root.render(createElement(Thread, { botId: "bot-2" })));
    const shown = state.mentionBots;
    expect(shown).toEqual(bots);
    expect(state.rosterSource).toBeNull();
    await act(async () => {
      await state.refreshMentionBots();
    });
    expect(state.mentionBots).toBe(shown);
    expect(state.rosterSource).toBe("live");
  });

  it("keeps the newest roster in the cache when an older refresh answers last", async () => {
    const older = deferred<MobileBot[]>();
    const newer = deferred<MobileBot[]>();
    const pending = [older, newer];
    vi.mocked(rpc).mockImplementation(async (method) =>
      method === "bots/list" ? pending.shift()!.promise : [],
    );
    await act(async () => root.render(createElement(Thread, { botId: "bot-1" })));
    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = state.refreshMentionBots();
      second = state.refreshMentionBots();
    });
    await act(async () => {
      newer.resolve([{ id: "bot-1", name: "Newest" }] as MobileBot[]);
      await second;
      older.resolve([{ id: "bot-1", name: "Stale" }] as MobileBot[]);
      await first;
    });

    expect(queryClient.getQueryData(["bots/list"])).toEqual([{ id: "bot-1", name: "Newest" }]);
  });

  it("uses the saved inbox offline even when a cached roster seeded the chat", async () => {
    queryClient.setQueryData(["bots/list"], [{ id: "bot-1", name: "Cached" }] as MobileBot[]);
    const saved = [
      { id: "bot-1", name: "Cached" },
      { id: "bot-2", name: "New" },
    ] as MobileBot[];
    vi.mocked(loadSavedInbox).mockResolvedValueOnce({ bots: saved } as never);
    vi.mocked(rpc).mockRejectedValue(new Error("offline"));
    await act(async () => root.render(createElement(Thread, { botId: "bot-2" })));
    await act(async () => {
      await state.refreshMentionBots();
    });
    expect(state.mentionBots).toEqual(saved);
    expect(state.rosterSource).toBe("saved");
  });

  it("refreshes the group title and mention roster when returning from settings", async () => {
    let groups = [group("group-1", "Old name")];
    vi.mocked(rpc).mockImplementation(async (method) => (method === "groups/list" ? groups : []));
    await render();
    await act(async () => {
      await state.refreshMentionRoster();
    });
    expect(state.mentionGroups).toEqual(groups);
    expect(router.setParams).not.toHaveBeenCalled();
    groups = [group("group-1", "New name")];
    await act(async () => {
      await state.refreshMentionRoster();
    });
    expect(state.mentionGroups).toEqual(groups);
    expect(router.setParams).toHaveBeenCalledWith({ name: "New name" });
    const refresh = state.refreshMentionRoster;
    await render({ groupId: "group-1", name: "New name" });
    expect(state.refreshMentionRoster).toBe(refresh);
    router.setParams.mockClear();
    await act(async () => {
      await state.refreshMentionRoster();
    });
    expect(router.setParams).not.toHaveBeenCalled();
  });

  it("keeps bot title refresh independent of a failed group request", async () => {
    const bots = [{ id: "bot-1", name: "Renamed bot" }] as MobileBot[];
    vi.mocked(rpc).mockImplementation(async (method) => {
      if (method === "bots/list") return bots;
      throw new Error("groups unavailable");
    });
    await act(async () => root.render(createElement(Thread, { botId: "bot-1", name: "Old bot" })));
    await act(async () => {
      await state.refreshMentionRoster();
    });
    expect(state.mentionBots).toEqual(bots);
    expect(router.setParams).toHaveBeenCalledWith({ name: "Renamed bot" });
  });

  it("keeps a successful group roster if the next refresh fails", async () => {
    const groups = [group("group-1", "New name")];
    vi.mocked(rpc).mockImplementation(async (method) => (method === "groups/list" ? groups : []));
    await render();
    await act(async () => {
      await state.refreshMentionRoster();
    });
    vi.mocked(rpc).mockRejectedValue(new Error("offline"));
    router.setParams.mockClear();
    await act(async () => {
      await state.refreshMentionRoster();
    });
    expect(state.mentionGroups).toEqual(groups);
    expect(router.setParams).not.toHaveBeenCalled();
  });

  it("refreshes groups even when the bot request fails", async () => {
    vi.mocked(rpc).mockImplementation(async (method) => {
      if (method === "groups/list") return [group("group-1", "New name")];
      throw new Error("bots unavailable");
    });
    await render();
    await act(async () => {
      await state.refreshMentionRoster();
    });
    expect(router.setParams).toHaveBeenCalledWith({ name: "New name" });
  });

  it("keeps a pending focus group refresh independent of live bot refreshes", async () => {
    const pending = deferred<MobileGroup[]>();
    vi.mocked(rpc).mockImplementation(async (method) =>
      method === "groups/list" ? pending.promise : [],
    );
    await render();
    let refresh!: Promise<void>;
    act(() => {
      refresh = state.refreshMentionRoster();
    });
    await act(async () => {
      await state.refreshMentionBots();
      await state.refreshMentionBots();
    });
    expect(vi.mocked(rpc).mock.calls.filter(([method]) => method === "groups/list")).toHaveLength(
      1,
    );
    await act(async () => {
      pending.resolve([group("group-1", "Renamed")]);
      await refresh;
    });
    expect(state.mentionGroups).toEqual([group("group-1", "Renamed")]);
    expect(router.setParams).toHaveBeenCalledWith({ name: "Renamed" });
  });

  it("ignores an older successful response after a newer success", async () => {
    const older = deferred<MobileGroup[]>();
    const newer = deferred<MobileGroup[]>();
    const pending = [older, newer];
    vi.mocked(rpc).mockImplementation(async (method) =>
      method === "groups/list" ? pending.shift()!.promise : [],
    );
    await render();
    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = state.refreshMentionRoster();
      second = state.refreshMentionRoster();
    });
    await act(async () => {
      newer.resolve([group("group-1", "Newest")]);
      await second;
    });
    await act(async () => {
      older.resolve([group("group-1", "Stale")]);
      await first;
    });
    expect(state.mentionGroups).toEqual([group("group-1", "Newest")]);
    expect(router.setParams).toHaveBeenCalledTimes(1);
  });

  it("accepts an earlier success when a later refresh failed", async () => {
    const older = deferred<MobileGroup[]>();
    const newer = deferred<MobileGroup[]>();
    const pending = [older, newer];
    vi.mocked(rpc).mockImplementation(async (method) =>
      method === "groups/list" ? pending.shift()!.promise : [],
    );
    await render();
    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = state.refreshMentionRoster();
      second = state.refreshMentionRoster();
    });
    await act(async () => {
      newer.reject(new Error("offline"));
      await second;
    });
    await act(async () => {
      older.resolve([group("group-1", "Saved")]);
      await first;
    });
    expect(state.mentionGroups).toEqual([group("group-1", "Saved")]);
    expect(router.setParams).toHaveBeenCalledWith({ name: "Saved" });
  });

  it.each(["switch", "unmount"])("ignores a late group response after %s", async (action) => {
    const pending = deferred<MobileGroup[]>();
    vi.mocked(rpc).mockImplementation(async (method) =>
      method === "groups/list" ? pending.promise : [],
    );
    await render();
    let refresh!: Promise<void>;
    act(() => {
      refresh = state.refreshMentionRoster();
    });
    if (action === "switch") await render({ groupId: "group-2", name: "Other" });
    else {
      act(() => root.unmount());
      root = createRoot(document.createElement("div"));
    }
    await act(async () => {
      pending.resolve([group("group-1", "Late")]);
      await refresh;
    });
    expect(router.setParams).not.toHaveBeenCalled();
  });
});
