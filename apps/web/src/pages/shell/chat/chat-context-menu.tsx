import { useLingui } from "@lingui/react/macro";
import type { Bot, BotSection, Group, Space, SpaceBot, SpaceGroup } from "@rakazo/contracts";
import { chatSnoozed, chatWoke } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { ContextMenu, toast } from "@rakazo/ui-web";
import type { ComponentProps, Dispatch, ReactNode, SetStateAction } from "react";
import { Suspense, useCallback, useEffect, useState } from "react";
import { lazyOverlay } from "../../../components/ErrorBoundary";
import { downloadArtifactBytes } from "../../../lib/pages/artifact-open";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import { rpcForSpace } from "../../../lib/query/rpc";
import { errorText } from "../../../lib/query/user-error";
import type { ShellDialogsState } from "../shell-dialogs";
import type { SnoozeChat } from "../sidebar/use-chat-snooze";
import type { useChatRead } from "./use-chat-read";

const BotContextMenu = lazyOverlay(() =>
  import("./bot-context-menu").then((module) => module.BotContextMenu),
);

type ChatRead = ReturnType<typeof useChatRead>;
type MenuBot = SpaceBot;
type MenuGroup = SpaceGroup;

export type ChatMenuTarget = { kind: "bot" | "group"; id: string };

/** Which chat's right-click menu is open, shared by the roster and search results. */
export type ChatMenuState = {
  menu: ChatMenuTarget | null;
  setMenu: Dispatch<SetStateAction<ChatMenuTarget | null>>;
  content: ReactNode;
  /** Whether the menu can act on this chat. */
  has: (target: ChatMenuTarget) => boolean;
};

function findMenuBot(
  bots: readonly Bot[],
  spaces: readonly Space[],
  id: string,
): MenuBot | undefined {
  const local = bots.find((item) => item.id === id);
  if (local) return local;
  for (const space of spaces) {
    const match = space.bots.find((item) => item.id === id);
    if (match) return match;
  }
  return undefined;
}

function findMenuGroup(
  groups: readonly Group[],
  spaces: readonly Space[],
  id: string,
): MenuGroup | undefined {
  const local = groups.find((item) => item.id === id);
  if (local) return local;
  for (const space of spaces) {
    const match = space.groups.find((item) => item.id === id);
    if (match) return match;
  }
  return undefined;
}

function toastFailure(fallback: string) {
  return (error: unknown) => {
    toast.error(errorText(error, fallback));
  };
}

/** The shared chat menu's state, and the menu for whichever roster chat it is open on. */
export function useChatMenu({
  bots,
  groups,
  spaces = [],
  sections,
  spaceId,
  ...menuProps
}: {
  bots: Bot[];
  groups: Group[];
  spaces?: Space[];
  sections: BotSection[];
  spaceId: string | undefined;
} & Omit<
  ComponentProps<typeof ChatContextMenu>,
  "bot" | "group" | "sections" | "spaceId" | "onClose"
>): ChatMenuState {
  const [menu, setMenu] = useState<ChatMenuTarget | null>(null);
  const close = useCallback(() => setMenu(null), []);
  const bot = menu?.kind === "bot" ? findMenuBot(bots, spaces, menu.id) : undefined;
  const group = menu?.kind === "group" ? findMenuGroup(groups, spaces, menu.id) : undefined;
  const chatSpaceId = (bot ?? group)?.spaceId ?? spaceId;
  const chatSections =
    chatSpaceId && chatSpaceId !== spaceId
      ? (spaces.find((space) => space.id === chatSpaceId)?.botSections ?? [])
      : sections;
  return {
    menu,
    setMenu,
    content:
      bot || group ? (
        <ChatContextMenu
          {...menuProps}
          bot={bot}
          group={group}
          sections={chatSections}
          spaceId={spaceId}
          onClose={close}
        />
      ) : null,
    // Search can list a chat the roster doesn't hold; it has no menu to show.
    has: (target) =>
      target.kind === "bot"
        ? Boolean(findMenuBot(bots, spaces, target.id))
        : Boolean(findMenuGroup(groups, spaces, target.id)),
  };
}

/** Opens the shared chat menu when its trigger child is right-clicked. */
export function ChatMenu({
  target,
  state,
  disabled,
  children,
}: {
  target: ChatMenuTarget;
  state: ChatMenuState;
  disabled?: boolean;
  children: ReactNode;
}) {
  const { menu, setMenu, content } = state;
  const { kind, id } = target;
  const open = menu?.kind === kind && menu.id === id;
  // The menu doesn't report closing when it unmounts open, such as when new search results
  // replace this row; release it so it can't reopen on its own later.
  useEffect(() => {
    if (!open) return;
    return () =>
      setMenu((current) => (current?.kind === kind && current.id === id ? null : current));
  }, [open, kind, id, setMenu]);
  return (
    <ContextMenu
      disabled={disabled}
      open={open}
      // A sibling row's menu may already own the state; only clear our own.
      onOpenChange={(next) =>
        setMenu((current) =>
          next ? { kind, id } : current?.kind === kind && current.id === id ? null : current,
        )
      }
    >
      {children}
      {open ? <Suspense fallback={null}>{content}</Suspense> : null}
    </ContextMenu>
  );
}

/** The right-click menu for a bot or group in the roster or search results. */
export function ChatContextMenu({
  rpc,
  bot,
  group,
  sections,
  spaceId,
  setSpaces,
  onClose,
  refreshBots,
  read,
  snooze,
  dialogs,
  openChatSettings,
  openSpaceChat,
}: {
  rpc: ReturnType<typeof createSpaceRpc>;
  bot: MenuBot | undefined;
  group: MenuGroup | undefined;
  sections: BotSection[];
  spaceId: string | undefined;
  setSpaces: Dispatch<SetStateAction<Space[]>>;
  onClose: () => void;
  refreshBots: (includeArchived?: boolean) => Promise<void>;
  read: Pick<ChatRead, "markBotRead" | "markBotUnread" | "toggleGroupUnread">;
  snooze: SnoozeChat;
  dialogs: ShellDialogsState;
  openChatSettings: (kind: "bot" | "group", id: string, spaceId?: string) => void;
  openSpaceChat: (spaceId: string, path: string) => void;
}) {
  const { t } = useLingui();
  const chat = bot ?? group;
  if (!chat) return null;
  const inCurrentSpace = !spaceId || chat.spaceId === spaceId;
  const client = inCurrentSpace ? rpc : rpcForSpace(chat.spaceId);
  const target = bot
    ? { kind: "bot" as const, chat: bot }
    : { kind: "group" as const, chat: group! };
  return (
    <BotContextMenu
      bot={chat}
      onClose={onClose}
      sections={sections}
      onTogglePinned={() => {
        onClose();
        const request = bot
          ? client.bots.update({ botId: bot.id, pinned: !bot.pinned })
          : client.groups.update({
              groupId: group!.id,
              pinned: !group!.pinned,
            });
        void request.then(() => refreshBots(), toastFailure(t`Could not update chat`));
      }}
      onToggleUnread={() => {
        const unread = !chat.unread;
        onClose();
        if (inCurrentSpace) {
          if (bot) {
            const request = unread ? read.markBotUnread(bot.id) : read.markBotRead(bot.id);
            void request.catch(() => undefined);
          } else {
            read.toggleGroupUnread(group!.id, unread);
          }
          return;
        }
        const rpcTarget = bot ? { botId: bot.id } : { groupId: group!.id };
        const request = unread
          ? client.threads.markUnread(rpcTarget)
          : client.threads.markRead(rpcTarget);
        void bestEffort(
          "toggle chat unread",
          request.then(() => {
            const now = Date.now();
            const apply = <
              T extends { id: string; unread?: boolean; snoozedUntil?: string | null },
            >(
              items: T[],
            ) =>
              items.map((item) =>
                item.id !== chat.id
                  ? item
                  : {
                      ...item,
                      unread,
                      ...(!unread && chatWoke(item, now) ? { snoozedUntil: null } : {}),
                    },
              );
            setSpaces((current) =>
              current.map((space) =>
                space.id !== chat.spaceId
                  ? space
                  : bot
                    ? { ...space, bots: apply(space.bots) }
                    : { ...space, groups: apply(space.groups) },
              ),
            );
            void bestEffort("refresh bots after toggling unread", refreshBots());
          }),
        );
      }}
      snoozed={chatSnoozed({ snoozedUntil: chat.snoozedUntil }, Date.now())}
      onSnooze={(until) => {
        onClose();
        snooze({ kind: target.kind, ...chat }, until);
      }}
      onMoveToSection={(sectionId) => {
        onClose();
        if (sectionId === chat.sectionId) return;
        const request = bot
          ? client.bots.update({ botId: bot.id, sectionId })
          : client.groups.update({ groupId: group!.id, sectionId });
        void request.then(() => refreshBots(), toastFailure(t`Could not update chat`));
      }}
      onCreateSection={() => {
        dialogs.setNewSectionTarget(target);
        onClose();
      }}
      onRenameSection={(sectionId) => {
        const section = sections.find((item) => item.id === sectionId);
        if (section) dialogs.setRenameSectionTarget({ section, spaceId: chat.spaceId });
        onClose();
      }}
      onEdit={() => {
        openChatSettings(bot ? "bot" : "group", chat.id, chat.spaceId);
        onClose();
      }}
      onDuplicate={() => {
        onClose();
        const request = bot
          ? client.bots.duplicate({ botId: bot.id })
          : client.groups.duplicate({ groupId: group!.id });
        void request.then(
          async (copy) => {
            await refreshBots();
            openSpaceChat(chat.spaceId, bot ? `/app/${copy.id}` : `/app/g/${copy.id}`);
          },
          toastFailure(bot ? t`Could not duplicate bot` : t`Could not create group`),
        );
      }}
      onExportChat={() => {
        onClose();
        const toastId = toast.loading(t`Exporting chat…`);
        client.threads
          .exportMarkdown(bot ? { botId: bot.id } : { groupId: group!.id })
          .then(({ fileName, markdown }) => {
            toast.dismiss(toastId);
            downloadArtifactBytes(
              fileName,
              "text/markdown;charset=utf-8",
              new TextEncoder().encode(markdown),
            );
          })
          .catch((error: unknown) =>
            toast.error(errorText(error, t`Could not export chat`), { id: toastId }),
          );
      }}
      onClear={
        (
          bot
            ? bot.conversationMode === "private" || (bot.canEdit ?? true)
            : (group!.canDelete ?? true)
        )
          ? () => {
              dialogs.setClearTarget(target);
              onClose();
            }
          : undefined
      }
      onArchive={
        !bot || (bot.canManageAccess ?? true)
          ? () => {
              onClose();
              const request = bot
                ? client.bots.archive({ botId: bot.id })
                : client.groups.archive({ groupId: group!.id });
              void request.then(
                () => refreshBots(true),
                toastFailure(bot ? t`Could not archive bot` : t`Could not update chat`),
              );
            }
          : undefined
      }
      onDelete={
        (bot ? (bot.canManageAccess ?? true) : (group!.canDelete ?? true))
          ? () => {
              if (bot) dialogs.setDeleteTarget(bot);
              else dialogs.setDeleteGroupTarget(group!);
              onClose();
            }
          : undefined
      }
    />
  );
}
