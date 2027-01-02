// @vitest-environment ctrl-dom

import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type { AppBootstrap, Bot, Space, SpaceBot } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import { useShellNavigation } from "../use-shell-navigation";
import { useRosterDrop, useSpaceRoster } from "./use-space-roster";

const remoteReorder = vi.hoisted(() => vi.fn(async () => ({ ok: true as const })));
const rpcForSpaceMock = vi.hoisted(() =>
  vi.fn(() => ({
    bots: { reorder: remoteReorder, update: vi.fn(async () => ({})) },
    groups: { update: vi.fn(async () => ({})) },
  })),
);

vi.mock("../../../lib/bootstrap", () => ({
  takeInitialBootstrap: () => null,
  applyAccountCapabilities: () => {},
  primeSpaceBootstrap: () => {},
  discardPrimedBootstrap: () => {},
  peekBootstrapSeed: () => undefined,
}));
vi.mock("../../../lib/query/query", async () => {
  const { QueryClient } = await import("@tanstack/react-query");
  return {
    queryClient: new QueryClient(),
    spaceSeedKey: () => [],
    lastChatKey: () => [],
    seedOnLeave: () => undefined,
  };
});
vi.mock("../../../lib/query/rpc", () => ({
  selectedSpaceId: () => "space-1",
  selectSpace: (id: string) => id,
  rpcForSpace: rpcForSpaceMock,
}));
vi.mock("../../../lib/query/user-error", () => ({ errorText: () => "" }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeBot(id: string, spaceId: string, pinned: boolean): SpaceBot {
  return {
    id,
    spaceId,
    name: id,
    pinned,
    sectionId: null,
    unread: false,
    snoozedUntil: null,
    updatedAt: "2026-12-16T10:00:00.000Z",
    status: "idle",
  } as unknown as SpaceBot;
}

describe("cross-space roster reordering", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    i18n.load("en", {});
    i18n.activate("en");
    container = document.createElement("div");
    document.body.appendChild(container);
    remoteReorder.mockClear();
    rpcForSpaceMock.mockClear();
  });

  afterEach(() => {
    container.remove();
  });

  it("reorders bots in a non-active Space and refuses drops across different Spaces", async () => {
    const staleList = deferred<{
      current: { bots: Bot[]; groups: never[]; botSections: never[] };
      spaces: Space[];
    }>();
    const activeReorder = vi.fn(async () => ({ ok: true as const }));
    const rpc = {
      spaces: { list: vi.fn(() => staleList.promise) },
      bots: {
        reorder: activeReorder,
        update: vi.fn(async () => ({})),
        listArchived: vi.fn(async () => []),
      },
      groups: { update: vi.fn(async () => ({})), listArchived: vi.fn(async () => []) },
      me: vi.fn(async () => ({ spaceId: "space-1" })),
    } as unknown as ReturnType<typeof createSpaceRpc>;

    const bot1 = makeBot("b1", "space-1", true);
    const bot2a = makeBot("b2a", "space-2", true);
    const bot2b = makeBot("b2b", "space-2", true);
    const seed = {
      me: { spaceId: "space-1", timezone: "UTC" },
      bots: [bot1 as unknown as Bot],
      groups: [],
      botSections: [],
      archivedBots: [],
      archivedGroups: [],
      spaces: [
        {
          id: "space-1",
          name: "Personal",
          isDefault: true,
          hasContent: true,
          bots: [bot1],
          groups: [],
          botSections: [],
          externalConversations: [],
        },
        {
          id: "space-2",
          name: "Work",
          isDefault: false,
          hasContent: true,
          bots: [bot2a, bot2b],
          groups: [],
          botSections: [],
          externalConversations: [],
        },
      ] as Space[],
      routines: [],
    } as unknown as AppBootstrap;

    let latestSpaces: Space[] = [];
    let drop!: ReturnType<typeof useRosterDrop>;
    let refreshBots!: () => Promise<void>;

    function Harness() {
      const { navigate, redirectKeepingOverlay } = useShellNavigation();
      const roster = useSpaceRoster({ rpc, seed, navigate, redirectKeepingOverlay });
      const activeGroupId = useRef<string | undefined>(undefined);
      refreshBots = roster.refreshBots;
      drop = useRosterDrop({
        rpc,
        bots: roster.bots,
        spaces: roster.spaces,
        openSpaceId: "space-1",
        reorderRosterBot: roster.reorderRosterBot,
        refreshBots: roster.refreshBots,
        refreshGroupThread: async () => ({}) as never,
        activeGroupId,
        setSendError: () => {},
      });
      latestSpaces = roster.spaces;
      return null;
    }

    const root = createRoot(container);
    await act(async () => {
      root.render(
        <I18nProvider i18n={i18n}>
          <BrowserRouter>
            <Harness />
          </BrowserRouter>
        </I18nProvider>,
      );
    });

    // A roster read starts before the reorder and answers after the reorder finishes.
    const inFlightRefresh = refreshBots();

    // Start dragging bot2a (from space-2).
    await act(async () => {
      drop.setDraggedBotId("b2a");
    });

    // Dropping onto bot1 (in space-1) must be refused.
    expect(drop.rosterDropAction({ kind: "bot", chat: bot1 }, true, "space-1")).toBeNull();

    // Dropping onto bot2b (also in space-2) resolves to reorder and persists via rpcForSpace("space-2").
    expect(drop.rosterDropAction({ kind: "bot", chat: bot2b }, true, "space-2")).toEqual({
      action: "reorder",
      targetBotId: "b2b",
    });

    await act(async () => {
      drop.applyRosterDrop({ kind: "bot", chat: bot2b }, true, ["b2a", "b2b"], "space-2");
    });

    expect(latestSpaces.find((s) => s.id === "space-2")?.bots.map((b) => b.id)).toEqual([
      "b2b",
      "b2a",
    ]);
    expect(rpcForSpaceMock).toHaveBeenCalledWith("space-2");
    expect(remoteReorder).toHaveBeenCalledWith({
      botIds: ["b2b", "b2a"],
      expectedBotIds: ["b2a", "b2b"],
    });
    expect(activeReorder).not.toHaveBeenCalled();

    // Now the stale read resolves with the old order; it must not undo the completed move.
    await act(async () => {
      staleList.resolve({
        current: { bots: [bot1 as unknown as Bot], groups: [], botSections: [] },
        spaces: seed.spaces,
      });
      await inFlightRefresh;
    });
    expect(latestSpaces.find((s) => s.id === "space-2")?.bots.map((b) => b.id)).toEqual([
      "b2b",
      "b2a",
    ]);

    await act(async () => root.unmount());
  });
});
