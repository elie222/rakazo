// @vitest-environment ctrl-dom

vi.mock("../../api/session", () => ({
  currentSessionGeneration: () => 0,
  currentSessionAccountGeneration: () => 0,
}));

import { i18n } from "@lingui/core";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import type { ReactNode } from "react";
import { act, createElement, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ArchivedBots from "../../../app/(settings)/archived-bots";
import type { ArchivedBotListProps } from "../../../components/inbox/archived-bot-list";
import type { MobileBot, MobileGroup } from "../../api/mobile-types";
import { confirmDeleteBot } from "../../bots/bot-lifecycle";
import { registerSettingsSheet } from "../../settings/settings-sheet";
import { onArchivedChatsChanged } from "./archived-chats";

const { rpc, groupRpc, alert, push, closeSettingsSheet, navigation, focus, selectSpace, spaces } =
  vi.hoisted(() => ({
    rpc: vi.fn(),
    selectSpace: vi.fn(async () => true),
    // Archived groups load beside the bots; their calls are kept apart from the bot call queue.
    groupRpc: vi.fn(),
    closeSettingsSheet: vi.fn(),
    alert: vi.fn(),
    push: vi.fn(),
    navigation: { setOptions: vi.fn() },
    focus: { current: undefined as (() => (() => void) | undefined) | undefined },
    spaces: { ids: ["space-a"], organizationId: undefined as string | undefined, failed: false },
  }));
const bot = { id: "bot-fixture", name: "Fixture", spaceId: "space-a" } as MobileBot;
const group: MobileGroup = {
  id: "group-fixture",
  name: "Crew",
  spaceId: "space-a",
  members: [],
  pinned: false,
  sectionId: null,
  archivedAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  preview: "",
  unread: false,
};
vi.mock("../../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../../api/api", () => ({
  selectedSpaceId: () => "space-a",
  currentApiBase: () => "https://example.test",
  captureApiRequestContext: async () => ({ apiBase: "https://example.test", headers: {} }),
  rpc: (procedure: string, ...args: unknown[]) =>
    procedure === "organizations/list"
      ? Promise.resolve({ organizations: [] })
      : procedure === "spaces/list"
        ? spaces.failed
          ? Promise.reject(new Error("offline"))
          : Promise.resolve({ spaces: spaces.ids.map((id) => ({ id, inboxOrganizationId: id })) })
        : procedure.startsWith("groups/")
          ? groupRpc(procedure, ...args)
          : rpc(procedure, ...args),
}));
vi.mock("../../api/api-server", () => ({
  selectSpace,
}));
vi.mock("expo-router", () => ({
  useRouter: () => ({ push }),
  useLocalSearchParams: () => ({ organizationId: spaces.organizationId }),
  useNavigation: () => navigation,
  useFocusEffect: (effect: () => (() => void) | undefined) => {
    focus.current = effect;
    useEffect(effect, [effect]);
  },
}));
vi.mock("react-native", () => ({
  Alert: { alert },
  ActivityIndicator: () => null,
  StyleSheet: { create: <T,>(styles: T) => styles },
  ScrollView: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  useWindowDimensions: () => ({ fontScale: 1, width: 390, height: 844 }),
  View: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  Text: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
}));
vi.mock("../../native/native", () => ({
  native: {},
  useMobileTokens: () => ({}),
  useResolvedAppearance: () => "light",
  useThemedStyles: <T,>(create: () => T) => create(),
}));
vi.mock("../../../components/native/native-action-button", () => ({
  NativeActionButton: () => null,
}));
vi.mock("../../layout/floating-header", () => ({ useFloatingHeaderInset: () => 0 }));
const addToSearchInbox = vi.hoisted(() => vi.fn());
vi.mock("../../search/search-inbox", () => ({
  addToSearchInbox,
  removeFromSearchInbox: vi.fn(),
  searchInboxSession: () => ({ generation: 3, apiBase: "http://api.test" }),
}));
vi.mock("../../native/native-controls", () => ({ iosAtLeast: () => true }));
vi.mock("../../../components/native/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../../../components/native/native-action-button", () => ({
  NativeActionButton: ({ label, onPress }: { label: string; onPress: () => void }) =>
    createElement("button", { type: "button", onClick: onPress }, label),
}));
vi.mock("../../../components/inbox/archived-bot-list", () => ({
  ArchivedBotList: ({
    bots,
    groups,
    pending,
    isDeleting,
    deleteConfirmationPending,
    isBotRestoreBlocked,
    isGroupRestoreBlocked,
    onOpen,
    onRestore,
    onDelete,
    onRestoreGroup,
  }: ArchivedBotListProps) =>
    createElement(
      "div",
      null,
      ...groups.map((item) =>
        createElement(
          "button",
          {
            key: item.id,
            type: "button",
            disabled: pending || isGroupRestoreBlocked?.(item),
            onClick: () => onRestoreGroup(item),
          },
          `Restore ${item.name}`,
        ),
      ),
      ...bots.map((item) => {
        const disabled = pending || isDeleting?.(item.id);
        return createElement(
          "div",
          { key: item.id, "data-bot": item.id },
          createElement(
            "button",
            { type: "button", disabled, onClick: () => onOpen(item) },
            item.name,
          ),
          createElement(
            "button",
            {
              type: "button",
              disabled: disabled || isBotRestoreBlocked?.(item),
              onClick: () => onRestore(item),
            },
            "Restore",
          ),
          createElement(
            "button",
            {
              type: "button",
              disabled: disabled || deleteConfirmationPending,
              onClick: () => onDelete(item),
            },
            "Delete",
          ),
        );
      }),
    ),
}));

describe("archived chat read failures", () => {
  let root: Root;
  let container: HTMLDivElement;
  let unregister: () => void;
  beforeEach(async () => {
    i18n.load("en", {});
    i18n.activate("en");
    vi.clearAllMocks();
    spaces.ids = ["space-a"];
    spaces.organizationId = undefined;
    spaces.failed = false;
    unregister = registerSettingsSheet(closeSettingsSheet);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    rpc.mockResolvedValue([bot]);
    groupRpc.mockResolvedValue([]);
    container = document.createElement("div");
    root = createRoot(container);
    await act(async () => root.render(<ArchivedBots />));
  });
  afterEach(() => {
    unregister();
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  it("drops the previous organization’s rows even when the next space lookup fails", async () => {
    spaces.organizationId = "space-a";
    groupRpc.mockResolvedValue([group]);
    await act(async () => root.render(<ArchivedBots />));
    expect(container.textContent).toContain(bot.name);
    expect(container.textContent).toContain(group.name);

    spaces.organizationId = "space-b";
    spaces.failed = true;
    await act(async () => root.render(<ArchivedBots />));
    expect(container.textContent).toContain("Try again");
    expect(container.textContent).not.toContain(bot.name);
    expect(container.textContent).not.toContain(group.name);
  });

  it("adds the archived bot to the inbox roster before opening its chat, so its title is complete", async () => {
    rpc.mockResolvedValueOnce({});
    await act(async () => container.querySelector("button")!.click());
    expect(addToSearchInbox).toHaveBeenCalledWith(
      { kind: "bot", bot },
      { generation: 3, apiBase: "http://api.test" },
    );
    expect(addToSearchInbox.mock.invocationCallOrder[0]).toBeLessThan(
      push.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it.each([new TypeError("Network request failed"), new Error("Request timed out")])(
    "retries a failed read without restoring the bot: %s",
    async (cause) => {
      rpc.mockRejectedValueOnce(cause);
      await act(async () => container.querySelector("button")!.click());
      expect(push).not.toHaveBeenCalled();
      expect(alert).toHaveBeenCalledWith("Could not load bot", expect.any(String), [
        { text: "Cancel", style: "cancel" },
        { text: "Try again", onPress: expect.any(Function) },
      ]);
      rpc.mockResolvedValueOnce({});
      await act(async () => alert.mock.calls[0]![2][1].onPress());
      expect(rpc).toHaveBeenLastCalledWith(
        "threads/get",
        { botId: bot.id },
        expect.objectContaining({
          requestContext: expect.objectContaining({
            headers: { "x-rakazo-space-id": bot.spaceId },
          }),
        }),
      );
      expect(push).toHaveBeenCalledWith({
        pathname: "/thread",
        params: { botId: bot.id, name: bot.name, readOnly: "1", spaceId: bot.spaceId },
      });
      // The chat finds the archived bot in the roster, so its title is complete at once.
      expect(addToSearchInbox).toHaveBeenCalledWith(
        { kind: "bot", bot },
        { generation: 3, apiBase: "http://api.test" },
      );
      expect(addToSearchInbox.mock.invocationCallOrder[0]).toBeLessThan(
        push.mock.invocationCallOrder[0] ?? 0,
      );
      expect(closeSettingsSheet.mock.invocationCallOrder[0]).toBeLessThan(
        push.mock.invocationCallOrder[0] ?? 0,
      );
      expect(rpc.mock.calls.map(([procedure]) => procedure)).toEqual([
        "bots/listArchived",
        "threads/get",
        "threads/get",
      ]);
    },
  );

  it.each(["left", "left and came back"])(
    "does not close settings or open the chat when its read finishes after the page was %s",
    async (path) => {
      let finishRead!: Deferred<unknown>;
      rpc.mockImplementationOnce(() => {
        finishRead = deferred<unknown>();
        return finishRead.promise;
      });
      await act(async () => container.querySelector("button")!.click());
      if (path === "left") await act(async () => root.render(null));
      else
        await act(async () => {
          focus.current!()?.();
          focus.current!();
        });
      await act(async () => finishRead.resolve({}));
      expect(selectSpace).not.toHaveBeenCalled();
      expect(closeSettingsSheet).not.toHaveBeenCalled();
      expect(push).not.toHaveBeenCalled();
    },
  );

  it.each(["resolve", "reject"])(
    "ignores a stale read that %ss after dismissing and reopening the sheet",
    async (outcome) => {
      let read!: Deferred<unknown>;
      rpc.mockImplementationOnce(() => {
        read = deferred<unknown>();
        return read.promise;
      });
      await act(async () => container.querySelector("button")!.click());
      await act(async () => root.render(null));
      await act(async () => root.render(<ArchivedBots />));
      expect(container.textContent).toContain(bot.name);
      await act(async () => {
        if (outcome === "resolve") read.resolve({});
        else read.reject(new Error("Request timed out"));
      });
      expect(closeSettingsSheet).not.toHaveBeenCalled();
      expect(push).not.toHaveBeenCalled();
      expect(alert).not.toHaveBeenCalled();

      rpc.mockResolvedValueOnce({});
      await act(async () => container.querySelector("button")!.click());
      expect(closeSettingsSheet).toHaveBeenCalledTimes(1);
      expect(push).toHaveBeenCalledTimes(1);
    },
  );

  it("ignores a failed read after blur and permits a new read on refocus", async () => {
    let failRead!: Deferred<never>;
    rpc.mockImplementationOnce(() => {
      failRead = deferred<never>();
      return failRead.promise;
    });
    await act(async () => container.querySelector("button")!.click());
    await act(async () => {
      focus.current!()?.();
      focus.current!();
    });
    await act(async () => failRead.reject(new Error("Request timed out")));
    expect(alert).not.toHaveBeenCalled();
    rpc.mockResolvedValueOnce({});
    await act(async () => container.querySelector("button")!.click());
    expect(push).toHaveBeenCalledTimes(1);
  });

  it("keeps a new read pending when an older focus's read finishes", async () => {
    const reads: ((value: unknown) => void)[] = [];
    rpc.mockImplementation((procedure) => {
      if (procedure === "bots/listArchived") return Promise.resolve([bot]);
      return new Promise((resolve) => reads.push(resolve));
    });
    await act(async () => container.querySelector("button")!.click());
    await act(async () => {
      focus.current!()?.();
      focus.current!();
    });
    await act(async () => container.querySelector("button")!.click());
    expect(reads).toHaveLength(2);
    await act(async () => reads[0]!({}));
    await act(async () => container.querySelector("button")!.click());
    expect(reads).toHaveLength(2);
    expect(push).not.toHaveBeenCalled();
    await act(async () => reads[1]!({}));
    expect(push).toHaveBeenCalledTimes(1);
  });

  it("ignores a retry alert from a dismissed sheet", async () => {
    rpc.mockRejectedValueOnce(new Error("Request timed out"));
    await act(async () => container.querySelector("button")!.click());
    const retry = alert.mock.calls[0]![2][1].onPress;
    await act(async () => root.render(null));
    await act(async () => root.render(<ArchivedBots />));
    await act(async () => retry());
    expect(rpc.mock.calls.filter(([procedure]) => procedure === "threads/get")).toHaveLength(1);
    expect(closeSettingsSheet).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });

  it("keeps explicit restoration available after a server rejects the read", async () => {
    rpc.mockRejectedValueOnce(new Error("Internal server error"));
    await act(async () => container.querySelector("button")!.click());
    expect(push).not.toHaveBeenCalled();
    rpc.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce([]);
    await act(async () => container.querySelectorAll("button")[1]!.click());
    expect(rpc).toHaveBeenCalledWith(
      "bots/restore",
      { botId: bot.id },
      expect.objectContaining({
        requestContext: expect.objectContaining({ headers: { "x-rakazo-space-id": bot.spaceId } }),
      }),
    );
    expect(container.textContent).toBe("No archived chats");
    expect(push).not.toHaveBeenCalled();
  });

  it.each(["Restore", "Delete"])("ignores a stale refresh after %s succeeds", async (action) => {
    let finishRefresh!: Deferred<MobileBot[]>;
    rpc.mockImplementationOnce(() => {
      finishRefresh = deferred<MobileBot[]>();
      return finishRefresh.promise;
    });
    await act(async () => {
      focus.current!();
    });
    // The stale refresh is restarted after the change, and the server no longer lists the bot.
    if (action === "Delete") rpc.mockResolvedValueOnce([]);
    rpc.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce([]);
    const button = [...container.querySelectorAll("button")].find(
      (item) => item.textContent === action,
    )!;
    await act(async () => button.click());
    if (action === "Delete") {
      await act(async () => alert.mock.calls[0]![2][1].onPress());
    }
    expect(container.textContent).toBe("No archived chats");
    await act(async () => finishRefresh.resolve([bot]));
    expect(container.textContent).toBe("No archived chats");
  });

  it("keeps loaded rows usable and retries a failed list refresh", async () => {
    rpc.mockRejectedValueOnce(new Error("Could not reach the server"));
    await act(async () => {
      focus.current!();
    });
    expect(container.textContent).toContain(bot.name);
    expect(container.textContent).toContain("Could not reach the server");
    const retry = [...container.querySelectorAll("button")].find(
      (item) => item.textContent === "Try again",
    )!;
    rpc.mockResolvedValueOnce([]);
    await act(async () => retry.click());
    expect(container.textContent).toBe("No archived chats");
  });

  it("lists archived groups and restores one", async () => {
    groupRpc.mockResolvedValueOnce([group]);
    await act(async () => {
      focus.current!();
    });
    expect(groupRpc).toHaveBeenCalledWith("groups/listArchived", {}, expect.anything());
    const restore = [...container.querySelectorAll("button")].find(
      (item) => item.textContent === "Restore Crew",
    )!;
    groupRpc.mockResolvedValueOnce({ ok: true });
    await act(async () => restore.click());
    expect(groupRpc).toHaveBeenCalledWith(
      "groups/restore",
      { groupId: group.id },
      expect.objectContaining({
        requestContext: expect.objectContaining({
          headers: { "x-rakazo-space-id": group.spaceId },
        }),
      }),
    );
    expect(container.textContent).not.toContain("Restore Crew");
    expect(container.textContent).toContain(bot.name);
  });

  it("keeps unrelated rows usable during a deletion preview and request", async () => {
    const other = { ...bot, id: "other-bot", name: "Other" };
    const groupMate = { ...bot, id: "group-mate", name: "Group mate" };
    const activeMember = { botId: "active-bot", name: "Active", color: "blue" };
    const affectedGroup = {
      ...group,
      id: "affected-group",
      name: "Affected",
      members: [
        ...[bot, groupMate].map(({ id, name }) => ({ botId: id, name, color: "blue" })),
        activeMember,
      ],
    };
    let archived = [bot, other, groupMate];
    const preview = deferred<[]>();
    const removal = deferred<{ ok: true }>();
    rpc.mockImplementation(async (procedure) => {
      if (procedure === "bots/listArchived") return archived;
      if (procedure === "bots/removePreview") return preview.promise;
      if (procedure === "bots/remove") return removal.promise;
      return [];
    });
    groupRpc.mockResolvedValueOnce([{ ...group, members: [activeMember] }, affectedGroup]);
    await act(async () => {
      focus.current!();
    });
    const row = (id: string) => container.querySelector(`[data-bot="${id}"]`)!;
    await act(async () => row(bot.id).querySelectorAll("button")[2]!.click());
    try {
      expect(row(bot.id).querySelector("button")!.disabled).toBe(true);
      expect(row(other.id).querySelector("button")!.disabled).toBe(false);
      expect(row(other.id).querySelectorAll("button")[2]!.disabled).toBe(true);
      expect(row(groupMate.id).querySelectorAll("button")[1]!.disabled).toBe(true);
      expect(row(other.id).querySelectorAll("button")[1]!.disabled).toBe(false);
      const restoreAffected = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "Restore Affected",
      )!;
      expect(restoreAffected.disabled).toBe(true);
      expect(alert).not.toHaveBeenCalled();
      await act(async () => preview.resolve([]));
      await act(async () => alert.mock.calls[0]![2][1].onPress());
      expect(row(bot.id).querySelector("button")!.disabled).toBe(true);
      expect(row(other.id).querySelectorAll("button")[2]!.disabled).toBe(false);
      expect(row(groupMate.id).querySelectorAll("button")[1]!.disabled).toBe(true);
      const restoreGroup = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "Restore Crew",
      )!;
      await act(async () => restoreGroup.click());
      expect(groupRpc).toHaveBeenCalledWith(
        "groups/restore",
        { groupId: group.id },
        expect.anything(),
      );

      await act(async () => root.render(null));
      await act(async () => root.render(<ArchivedBots />));
      expect(row(bot.id).querySelector("button")!.disabled).toBe(true);
    } finally {
      preview.resolve([]);
      archived = [other, groupMate];
      await act(async () => removal.resolve({ ok: true }));
    }
    expect(row(bot.id)).toBeNull();
    expect(row(other.id).querySelector("button")!.disabled).toBe(false);
  });

  it("pauses restores during a deletion when the archived group list could not refresh", async () => {
    const other = { ...bot, id: "other-bot", name: "Other" };
    const preview = deferred<[]>();
    const removal = deferred<{ ok: true }>();
    rpc.mockImplementation(async (procedure) => {
      if (procedure === "bots/listArchived") return [bot, other];
      if (procedure === "bots/removePreview") return preview.promise;
      if (procedure === "bots/remove") return removal.promise;
      return [];
    });
    groupRpc.mockResolvedValueOnce([group]);
    await act(async () => {
      focus.current!();
    });
    groupRpc.mockRejectedValueOnce(new Error("offline"));
    await act(async () => {
      focus.current!();
    });
    const row = (id: string) => [
      ...container.querySelectorAll<HTMLButtonElement>(`[data-bot="${id}"] button`),
    ];
    const restoreGroup = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Restore Crew",
    )!;
    const restoreOther = row(other.id)[1]!;
    expect(restoreOther.disabled).toBe(false);
    expect(restoreGroup.disabled).toBe(false);
    try {
      await act(async () => row(bot.id)[2]!.click());
      expect(restoreOther.disabled).toBe(true);
      expect(restoreGroup.disabled).toBe(true);
      expect(row(other.id)[0]!.disabled).toBe(false);
      await act(async () => preview.resolve([]));
      await act(async () => alert.mock.lastCall?.[2][1].onPress());
      expect(restoreOther.disabled).toBe(true);
      expect(restoreGroup.disabled).toBe(true);
    } finally {
      preview.resolve([]);
      groupRpc.mockResolvedValueOnce([group]);
      await act(async () => removal.resolve({ ok: true }));
    }
    expect(restoreOther.disabled).toBe(false);
    expect(restoreGroup.disabled).toBe(false);
  });

  it("keeps unrelated restores available when another Space's group list fails", async () => {
    spaces.ids = ["space-a", "space-b"];
    const other = { ...bot, id: "other-bot", name: "Other" };
    const removal = deferred<{ ok: true }>();
    rpc.mockImplementation(async (procedure, _input, options) => {
      if (procedure === "bots/listArchived") {
        return options.requestContext.headers["x-rakazo-space-id"] === "space-a"
          ? [bot, other]
          : [];
      }
      if (procedure === "bots/remove") return removal.promise;
      return [];
    });
    groupRpc.mockImplementation(async (_procedure, _input, options) => {
      if (options.requestContext.headers["x-rakazo-space-id"] === "space-b")
        throw new Error("offline");
      return [group];
    });
    await act(async () => {
      focus.current!();
    });
    const row = (id: string) => container.querySelector(`[data-bot="${id}"]`)!;
    try {
      await act(async () => row(bot.id).querySelectorAll("button")[2]!.click());
      await act(async () => alert.mock.lastCall?.[2][1].onPress());
      expect(row(bot.id).querySelectorAll("button")[1]!.disabled).toBe(true);
      expect(row(other.id).querySelectorAll("button")[1]!.disabled).toBe(false);
      const restoreGroup = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "Restore Crew",
      )!;
      expect(restoreGroup.disabled).toBe(false);
    } finally {
      await act(async () => removal.resolve({ ok: true }));
    }
  });

  it("pauses restores when a pending active bot deletion may affect an unlisted group", async () => {
    const active = { id: "active-bot", name: "Active" };
    const context = {
      apiBase: "https://example.test",
      headers: { "x-rakazo-space-id": "space-a" },
    };
    const removal = deferred<{ ok: true }>();
    rpc.mockResolvedValueOnce([{ id: "active-group", name: "Active group" }]);
    await confirmDeleteBot(active, vi.fn(), () => true, context);
    const restore = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Restore",
    )!;
    expect(restore.disabled).toBe(false);
    try {
      rpc.mockReturnValueOnce(removal.promise);
      await act(async () => alert.mock.lastCall?.[2][1].onPress());
      expect(restore.disabled).toBe(true);
    } finally {
      await act(async () => removal.resolve({ ok: true }));
    }
    expect(restore.disabled).toBe(false);
  });

  it("keeps archived restores available after a delete request times out", async () => {
    const active = { id: "active-bot", name: "Active" };
    const context = {
      apiBase: "https://example.test",
      headers: { "x-rakazo-space-id": "space-a" },
    };
    rpc.mockResolvedValueOnce([]);
    await confirmDeleteBot(active, vi.fn(), () => true, context);
    rpc.mockRejectedValueOnce(
      Object.assign(new Error("Request timed out"), { name: "TimeoutError" }),
    );
    await act(async () => alert.mock.lastCall?.[2][1].onPress());
    await act(async () => {
      focus.current!();
    });
    const restore = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Restore",
    )!;
    expect(restore.disabled).toBe(false);
    expect(rpc.mock.calls.filter(([procedure]) => procedure === "bots/removePreview")).toHaveLength(
      1,
    );
  });

  it("updates the inbox's archived count after a restore or delete, not after a failure", async () => {
    const changed = vi.fn();
    const stop = onArchivedChatsChanged(changed);
    groupRpc.mockResolvedValueOnce([group]);
    await act(async () => {
      focus.current!();
    });
    const button = (label: string) =>
      [...container.querySelectorAll("button")].find((item) => item.textContent === label)!;
    groupRpc.mockRejectedValueOnce(new Error("offline"));
    await act(async () => button("Restore Crew").click());
    expect(changed).not.toHaveBeenCalled();
    groupRpc.mockResolvedValueOnce({ ok: true });
    await act(async () => button("Restore Crew").click());
    expect(changed).toHaveBeenCalledTimes(1);
    rpc.mockResolvedValueOnce({ ok: true });
    await act(async () => button("Restore").click());
    expect(changed).toHaveBeenCalledTimes(2);
    stop();
  });

  it("keeps a group whose restore fails and uses the native alert", async () => {
    groupRpc.mockResolvedValueOnce([group]);
    await act(async () => {
      focus.current!();
    });
    groupRpc.mockRejectedValueOnce(new Error("offline"));
    const restore = [...container.querySelectorAll("button")].find(
      (item) => item.textContent === "Restore Crew",
    )!;
    await act(async () => restore.click());
    expect(alert).toHaveBeenCalledWith("Could not update chat", "offline");
    expect(container.textContent).toContain("Restore Crew");
  });

  it("shows archived groups when no bots are archived", async () => {
    rpc.mockResolvedValueOnce([]);
    groupRpc.mockResolvedValueOnce([group]);
    await act(async () => {
      focus.current!();
    });
    expect(container.textContent).toBe("Restore Crew");
  });

  it("names chats when the archived lists fail to load", async () => {
    await act(async () => root.render(null));
    rpc.mockResolvedValueOnce([]);
    groupRpc.mockRejectedValueOnce(new Error(""));
    await act(async () => root.render(<ArchivedBots />));
    expect(container.textContent).toContain("Could not load chats");
  });

  it("shows archived bots when the groups list fails", async () => {
    await act(async () => root.render(null));
    groupRpc.mockRejectedValueOnce(new Error(""));
    await act(async () => root.render(<ArchivedBots />));
    expect(container.textContent).toContain(bot.name);
    expect(container.textContent).toContain("Could not load chats");
  });

  it("doesn't drop a later visit's list when a group restore finishes after leaving", async () => {
    groupRpc.mockResolvedValueOnce([group]);
    await act(async () => {
      focus.current!();
    });
    let finishRestore!: Deferred<unknown>;
    groupRpc.mockImplementationOnce(() => {
      finishRestore = deferred<unknown>();
      return finishRestore.promise;
    });
    const restore = [...container.querySelectorAll("button")].find(
      (item) => item.textContent === "Restore Crew",
    )!;
    await act(async () => restore.click());
    let finishList!: Deferred<MobileBot[]>;
    // Leaving runs one more load that is aborted at once; the return visit's load stays open
    // until the restore finishes and refreshes it.
    rpc
      .mockResolvedValueOnce([bot])
      .mockImplementationOnce(() => {
        finishList = deferred<MobileBot[]>();
        return finishList.promise;
      })
      .mockResolvedValueOnce([]);
    groupRpc.mockResolvedValueOnce([group]).mockResolvedValueOnce([]);
    await act(async () => {
      focus.current!()?.();
      focus.current!();
    });
    await act(async () => finishRestore.resolve({ ok: true }));
    await act(async () => finishList.resolve([]));
    expect(container.textContent).toBe("No archived chats");
  });

  it("reloads both lists after a restore, since a group comes back with its bots", async () => {
    groupRpc.mockResolvedValueOnce([group]);
    await act(async () => {
      focus.current!();
    });
    const restore = [...container.querySelectorAll("button")].find(
      (item) => item.textContent === "Restore Crew",
    )!;
    // Restoring the group also restored its archived bot, so the server no longer lists it.
    groupRpc.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce([]);
    rpc.mockResolvedValueOnce([]);
    await act(async () => restore.click());
    expect(container.textContent).toBe("No archived chats");
  });

  it("keeps the bots load error after restoring the last group", async () => {
    await act(async () => root.render(null));
    rpc.mockRejectedValueOnce(new Error(""));
    groupRpc.mockResolvedValueOnce([group]);
    await act(async () => root.render(<ArchivedBots />));
    // The reload after the restore fails for bots again.
    groupRpc.mockResolvedValueOnce({ ok: true });
    rpc.mockRejectedValueOnce(new Error(""));
    const restore = [...container.querySelectorAll("button")].find(
      (item) => item.textContent === "Restore Crew",
    )!;
    await act(async () => restore.click());
    expect(container.textContent).toBe("Could not load chatsTry again");
  });

  it("keeps the groups load error after restoring the last bot", async () => {
    await act(async () => root.render(null));
    groupRpc.mockRejectedValueOnce(new Error(""));
    await act(async () => root.render(<ArchivedBots />));
    // The reload after the restore fails for groups again.
    rpc.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce([]);
    groupRpc.mockRejectedValueOnce(new Error(""));
    const restore = [...container.querySelectorAll("button")].find(
      (item) => item.textContent === "Restore",
    )!;
    await act(async () => restore.click());
    expect(container.textContent).toBe("Could not load chatsTry again");
  });

  it("keeps a bots retry that is running when a group is restored", async () => {
    await act(async () => root.render(null));
    rpc.mockRejectedValueOnce(new Error(""));
    groupRpc.mockResolvedValueOnce([group]);
    await act(async () => root.render(<ArchivedBots />));
    let finishRetry!: Deferred<MobileBot[]>;
    rpc.mockImplementationOnce(() => {
      finishRetry = deferred<MobileBot[]>();
      return finishRetry.promise;
    });
    groupRpc.mockResolvedValueOnce([group]);
    const retry = [...container.querySelectorAll("button")].find(
      (item) => item.textContent === "Try again",
    )!;
    await act(async () => retry.click());
    groupRpc.mockResolvedValueOnce({ ok: true });
    const restore = [...container.querySelectorAll("button")].find(
      (item) => item.textContent === "Restore Crew",
    )!;
    await act(async () => restore.click());
    await act(async () => finishRetry.resolve([bot]));
    expect(container.textContent).toContain(bot.name);
    expect(container.textContent).not.toContain("Could not load chats");
    expect(container.textContent).not.toContain("Restore Crew");
  });

  it("refreshes a later visit when a group restore from an earlier visit finishes", async () => {
    await act(async () => root.render(null));
    groupRpc.mockResolvedValueOnce([group]);
    await act(async () => root.render(<ArchivedBots />));
    let finishRestore!: Deferred<unknown>;
    groupRpc.mockImplementationOnce(() => {
      finishRestore = deferred<unknown>();
      return finishRestore.promise;
    });
    const restore = [...container.querySelectorAll("button")].find(
      (item) => item.textContent === "Restore Crew",
    )!;
    await act(async () => restore.click());
    groupRpc.mockResolvedValueOnce([group]).mockResolvedValueOnce([group]);
    await act(async () => {
      focus.current!()?.();
      focus.current!();
    });
    expect(container.textContent).toContain("Restore Crew");
    await act(async () => finishRestore.resolve({ ok: true }));
    expect(container.textContent).not.toContain("Restore Crew");
    expect(container.textContent).toContain(bot.name);
  });

  it("doesn't alert for a group restore that fails after leaving", async () => {
    await act(async () => root.render(null));
    groupRpc.mockResolvedValueOnce([group]);
    await act(async () => root.render(<ArchivedBots />));
    let failRestore!: Deferred<never>;
    groupRpc.mockImplementationOnce(() => {
      failRestore = deferred<never>();
      return failRestore.promise;
    });
    const restore = [...container.querySelectorAll("button")].find(
      (item) => item.textContent === "Restore Crew",
    )!;
    await act(async () => restore.click());
    await act(async () => root.render(null));
    await act(async () => failRestore.reject(new Error("offline")));
    expect(alert).not.toHaveBeenCalled();
  });

  it.each(["Restore", "Delete"])(
    "keeps a groups retry that is running when a bot %s succeeds",
    async (action) => {
      await act(async () => root.render(null));
      groupRpc.mockRejectedValueOnce(new Error(""));
      await act(async () => root.render(<ArchivedBots />));
      let finishRetry!: Deferred<MobileGroup[]>;
      groupRpc.mockImplementationOnce(() => {
        finishRetry = deferred<MobileGroup[]>();
        return finishRetry.promise;
      });
      rpc.mockResolvedValueOnce([bot]);
      const retry = [...container.querySelectorAll("button")].find(
        (item) => item.textContent === "Try again",
      )!;
      await act(async () => retry.click());
      if (action === "Delete") rpc.mockResolvedValueOnce([]);
      rpc.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce([]);
      groupRpc.mockResolvedValueOnce([group]);
      const button = [...container.querySelectorAll("button")].find(
        (item) => item.textContent === action,
      )!;
      await act(async () => button.click());
      if (action === "Delete") await act(async () => alert.mock.calls[0]![2][1].onPress());
      await act(async () => finishRetry.resolve([group]));
      expect(container.textContent).toBe("Restore Crew");
    },
  );

  it.each(["Restore", "Delete"])(
    "refreshes a later visit when a bot %s from an earlier visit finishes",
    async (action) => {
      let finish!: Deferred<unknown>;
      const button = [...container.querySelectorAll("button")].find(
        (item) => item.textContent === action,
      )!;
      if (action === "Delete") await act(async () => button.click());
      rpc.mockImplementationOnce(() => {
        finish = deferred<unknown>();
        return finish.promise;
      });
      if (action === "Delete") await act(async () => alert.mock.calls[0]![2][1].onPress());
      else await act(async () => button.click());
      await act(async () => {
        focus.current!()?.();
        focus.current!();
      });
      expect(container.textContent).toContain(bot.name);
      rpc.mockResolvedValueOnce([]);
      await act(async () => finish.resolve({ ok: true }));
      expect(container.textContent).toBe("No archived chats");
    },
  );

  it.each(["Restore", "Delete"])(
    "doesn't alert for a bot %s that fails after leaving",
    async (action) => {
      let fail!: Deferred<never>;
      const button = [...container.querySelectorAll("button")].find(
        (item) => item.textContent === action,
      )!;
      if (action === "Delete") await act(async () => button.click());
      rpc.mockImplementationOnce(() => {
        fail = deferred<never>();
        return fail.promise;
      });
      if (action === "Delete") await act(async () => alert.mock.calls[0]![2][1].onPress());
      else await act(async () => button.click());
      const alerts = alert.mock.calls.length;
      await act(async () => root.render(null));
      await act(async () => fail.reject(new Error("offline")));
      expect(alert).toHaveBeenCalledTimes(alerts);
    },
  );
});
