// @vitest-environment ctrl-dom

import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type { Bot, BotSection, Group, Space, SpaceBot } from "@rakazo/contracts";
import { toast } from "@rakazo/ui-web";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import type { ShellDialogsState } from "../shell-dialogs";
import type { ChatMenuState } from "./chat-context-menu";
import { useChatMenu } from "./chat-context-menu";

const remoteRpc = vi.hoisted(() => ({
  bots: {
    update: vi.fn(async () => ({})),
    duplicate: vi.fn(async () => ({ id: "copy-1" })),
    archive: vi.fn(async () => ({})),
  },
  groups: {
    update: vi.fn(async () => ({})),
    duplicate: vi.fn(async () => ({ id: "gcopy-1" })),
    archive: vi.fn(async () => ({})),
  },
  threads: {
    markUnread: vi.fn(async () => ({})),
    markRead: vi.fn(async () => ({})),
    exportMarkdown: vi.fn(async () => ({ fileName: "chat.md", markdown: "# hi" })),
  },
}));
const rpcForSpaceMock = vi.hoisted(() => vi.fn(() => remoteRpc));

vi.mock("../../../lib/query/rpc", () => ({
  rpcForSpace: rpcForSpaceMock,
}));

const capturedMenu = vi.hoisted(() => ({
  props: null as Record<string, unknown> | null,
}));

vi.mock("./bot-context-menu", () => ({
  BotContextMenu: (props: Record<string, unknown>) => {
    capturedMenu.props = props;
    return null;
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("useChatMenu across spaces", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    i18n.load("en", {});
    i18n.activate("en");
    container = document.createElement("div");
    document.body.appendChild(container);
    capturedMenu.props = null;
    rpcForSpaceMock.mockClear();
    remoteRpc.bots.update.mockClear();
    remoteRpc.bots.duplicate.mockClear();
    remoteRpc.bots.archive.mockClear();
    remoteRpc.threads.markUnread.mockClear();
  });

  afterEach(() => {
    container.remove();
  });

  it("opens and runs actions for a bot in another Space using that Space's rpc and sections", async () => {
    const activeRpc = {
      bots: { update: vi.fn(), duplicate: vi.fn(), archive: vi.fn() },
      groups: { update: vi.fn(), duplicate: vi.fn(), archive: vi.fn() },
      threads: { markUnread: vi.fn(), markRead: vi.fn(), exportMarkdown: vi.fn() },
    } as unknown as ReturnType<typeof createSpaceRpc>;
    const refreshBots = vi.fn(async () => undefined);
    const openChatSettings = vi.fn();
    const openSpaceChat = vi.fn();
    const otherSection: BotSection = { id: "sec-other", name: "Work" } as BotSection;
    const otherBot = {
      id: "bot-other",
      spaceId: "space-2",
      name: "Work Bot",
      pinned: false,
      sectionId: null,
      unread: false,
      snoozedUntil: null,
      conversationMode: "shared",
      canEdit: false,
      canManageAccess: false,
    } as unknown as SpaceBot;

    let menuState: ChatMenuState | undefined;
    let latestSpaces: Space[] = [];

    function Harness() {
      const [spaces, setSpaces] = useState<Space[]>([
        {
          id: "space-2",
          name: "Work",
          isDefault: false,
          hasContent: true,
          bots: [otherBot],
          groups: [],
          botSections: [otherSection],
          externalConversations: [],
        },
      ]);
      latestSpaces = spaces;
      menuState = useChatMenu({
        bots: [{ id: "bot-1", spaceId: "space-1", name: "Home" } as Bot],
        groups: [] as Group[],
        spaces,
        rpc: activeRpc,
        sections: [],
        spaceId: "space-1",
        setSpaces,
        refreshBots,
        read: {
          markBotRead: vi.fn(async () => undefined),
          markBotUnread: vi.fn(async () => undefined),
          toggleGroupUnread: vi.fn(),
        },
        snooze: vi.fn(),
        dialogs: {
          setNewSectionTarget: vi.fn(),
          setRenameSectionTarget: vi.fn(),
          setClearTarget: vi.fn(),
          setDeleteTarget: vi.fn(),
          setDeleteGroupTarget: vi.fn(),
        } as unknown as ShellDialogsState,
        openChatSettings,
        openSpaceChat,
      });
      return <>{menuState.content}</>;
    }

    const root = createRoot(container);
    await act(async () => {
      root.render(
        <I18nProvider i18n={i18n}>
          <Harness />
        </I18nProvider>,
      );
    });

    expect(menuState!.has({ kind: "bot", id: "bot-other" })).toBe(true);

    await act(async () => {
      menuState!.setMenu({ kind: "bot", id: "bot-other" });
    });

    expect(capturedMenu.props).not.toBeNull();
    expect(capturedMenu.props!.sections).toEqual([otherSection]);
    expect(capturedMenu.props!.onClear).toBeUndefined();
    expect(capturedMenu.props!.onArchive).toBeUndefined();
    expect(capturedMenu.props!.onDelete).toBeUndefined();

    // Pin uses space-2's client, not space-1's.
    await act(async () => {
      (capturedMenu.props!.onTogglePinned as () => void)();
    });
    expect(rpcForSpaceMock).toHaveBeenCalledWith("space-2");
    expect(remoteRpc.bots.update).toHaveBeenCalledWith({ botId: "bot-other", pinned: true });
    expect(activeRpc.bots.update).not.toHaveBeenCalled();

    // Mark as Unread updates space-2's client and optimistic space state.
    await act(async () => {
      menuState!.setMenu({ kind: "bot", id: "bot-other" });
    });
    await act(async () => {
      (capturedMenu.props!.onToggleUnread as () => void)();
    });
    expect(remoteRpc.threads.markUnread).toHaveBeenCalledWith({ botId: "bot-other" });
    expect(latestSpaces[0]!.bots[0]!.unread).toBe(true);

    // Edit Profile passes space-2 so Shell switches Spaces before opening settings.
    await act(async () => {
      menuState!.setMenu({ kind: "bot", id: "bot-other" });
    });
    await act(async () => {
      (capturedMenu.props!.onEdit as () => void)();
    });
    expect(openChatSettings).toHaveBeenCalledWith("bot", "bot-other", "space-2");

    // Duplicate creates in space-2 and opens the copy in space-2.
    await act(async () => {
      menuState!.setMenu({ kind: "bot", id: "bot-other" });
    });
    await act(async () => {
      (capturedMenu.props!.onDuplicate as () => void)();
    });
    expect(remoteRpc.bots.duplicate).toHaveBeenCalledWith({ botId: "bot-other" });
    expect(openSpaceChat).toHaveBeenCalledWith("space-2", "/app/copy-1");

    await act(async () => root.unmount());
  });

  it.each([
    ["onTogglePinned", "update"],
    ["onMoveToSection", "update"],
    ["onDuplicate", "duplicate"],
    ["onArchive", "archive"],
  ] as const)("says why %s was refused", async (action, method) => {
    const toastError = vi.spyOn(toast, "error");
    const refusal = "Only this Space's owner can create bots here";
    remoteRpc.bots[method].mockRejectedValueOnce(new Error(refusal));
    const options = {
      rpc: remoteRpc,
      bots: [{ id: "bot-1", spaceId: "space-1", name: "Home", sectionId: null }],
      groups: [],
      sections: [],
      spaceId: "space-1",
      refreshBots: vi.fn(async () => undefined),
    } as unknown as Parameters<typeof useChatMenu>[0];
    let menuState: ChatMenuState | undefined;

    function Harness() {
      menuState = useChatMenu(options);
      return <>{menuState.content}</>;
    }

    const root = createRoot(container);
    await act(async () => {
      root.render(
        <I18nProvider i18n={i18n}>
          <Harness />
        </I18nProvider>,
      );
    });
    await act(async () => {
      menuState!.setMenu({ kind: "bot", id: "bot-1" });
    });

    await act(async () => {
      (capturedMenu.props![action] as (sectionId: string) => void)("sec-1");
    });

    expect(toastError).toHaveBeenCalledWith(refusal);
    expect(options.refreshBots).not.toHaveBeenCalled();
    toastError.mockRestore();
    await act(async () => root.unmount());
  });
});
