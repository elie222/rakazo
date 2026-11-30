import { useLingui } from "@lingui/react/macro";
import type { SpaceBot, SpaceGroup } from "@rakazo/contracts";
import { createSnoozeQueue } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { useCallback, useRef, useState } from "react";
import { Alert } from "react-native";
import type { BotOrganizationUpdate } from "../../components/inbox/bot-organize-modal";
import type { ApiRequestContext } from "../api/api";
import { captureApiRequestContext, currentApiBase, rpc, selectedSpaceId } from "../api/api";
import type { MobileBot, MobileBotSection, MobileGroup, MobileSpace } from "../api/mobile-types";
import { currentSessionGeneration, loadSessionToken } from "../api/session";
import { errorText } from "../api/user-error";
import {
  alertGroupNotDeleted,
  confirmDeleteBot,
  confirmDeleteGroup,
  deleteGroup,
} from "../bots/bot-lifecycle";
import { useConfirmationGuard } from "../native/use-confirmation-guard";
import {
  afterChatNotifyChange,
  dismissThreadNotifications,
} from "../notifications/live-notifications";
import { sendWith } from "../query/query";
import { removeFromSearchInbox } from "../search/search-inbox";
import { useLeaveDeletedChat } from "../thread/use-leave-deleted-chat";
import { notifyArchivedChatsChanged } from "./archived/archived-chats";
import { chatRpc } from "./chat-rpc";
import type { InboxChatKind, InboxRowAction } from "./inbox-swipe";
import { chatTarget, createLatestQueue, unreadOverrideKey } from "./inbox-swipe";
import { confirmDeleteSection } from "./sections/confirm-delete-section";
import { promptSectionName } from "./sections/section-name-prompt";
import type { SectionTruth } from "./use-inbox";

type ListUpdate<T> = Dispatch<SetStateAction<T[]>>;

/** Row actions on inbox chats: read state, pin, archive, delete, organize and sections. */
export function useInboxChatActions({
  confirmationActive,
  loadBots,
  setBots,
  setGroups,
  setSpaces,
  botSections,
  setBotSections,
  sectionSaves,
  sectionTruth,
}: {
  confirmationActive?: boolean;
  loadBots: () => Promise<unknown>;
  setBots: ListUpdate<MobileBot>;
  setGroups: ListUpdate<MobileGroup>;
  setSpaces: ListUpdate<MobileSpace>;
  botSections: MobileBotSection[];
  setBotSections: ListUpdate<MobileBotSection>;
  /** Spaces whose section order has a save queued or on its way; shared with the inbox load. */
  sectionSaves: RefObject<Set<string>>;
  sectionTruth: RefObject<SectionTruth>;
}) {
  const { t } = useLingui();
  const leaveDeletedChat = useLeaveDeletedChat();
  const beginDelete = useConfirmationGuard(confirmationActive);
  const [unreadOverrides, setUnreadOverrides] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );
  // Chats whose archive is in flight, by unreadOverrideKey; hidden until it settles.
  const [archiving, setArchiving] = useState<ReadonlySet<string>>(() => new Set());
  // One path for the long-press sheet and the swipe actions.
  const [sendReadState] = useState(() => createLatestQueue<boolean>());
  const [snoozeQueue] = useState(createSnoozeQueue);
  const updateChat = useCallback(
    async (
      kind: InboxChatKind,
      chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup,
      update: BotOrganizationUpdate,
    ) => {
      await chatRpc(chat.spaceId, `${kind}s/update`, { ...chatTarget(kind, chat.id), ...update });
      if (kind === "bot" && update.notifyOnFinish !== undefined) {
        await afterChatNotifyChange(
          currentApiBase(),
          await loadSessionToken(),
          selectedSpaceId() ?? "",
          {
            botId: chat.id,
            threadId: "threadId" in chat ? chat.threadId : undefined,
            notify: update.notifyOnFinish,
          },
        );
      }
      await loadBots();
    },
    [loadBots],
  );
  const runRowAction = useCallback(
    async (
      kind: InboxChatKind,
      chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup,
      action: InboxRowAction,
    ) => {
      if (action === "read" || action === "unread") {
        const key = unreadOverrideKey(kind, chat.id);
        // Queued changes belong to the session and the chat's own Space.
        const spaceId = chat.spaceId ?? selectedSpaceId();
        const session = currentSessionGeneration();
        setUnreadOverrides((current) => new Map(current).set(key, action === "unread"));
        if (action === "read") {
          void dismissThreadNotifications(
            kind === "group"
              ? { groupId: chat.id }
              : "threadId" in chat && chat.threadId
                ? { threadId: chat.threadId }
                : { botId: chat.id },
          ).catch(() => undefined);
        }
        await sendReadState(
          key,
          action === "unread",
          async (unread) => {
            const context = await captureApiRequestContext();
            if (context.sessionGeneration !== session) return;
            const headers = { ...context.headers };
            if (spaceId) headers["x-rakazo-space-id"] = spaceId;
            else delete headers["x-rakazo-space-id"];
            await rpc(
              unread ? "threads/markUnread" : "threads/markRead",
              chatTarget(kind, chat.id),
              { requestContext: { ...context, headers } },
            );
            const mark = <T extends { id: string; unread: boolean }>(chats: T[]) =>
              chats.map((item) => (item.id === chat.id ? { ...item, unread } : item));
            if (kind === "bot") setBots(mark);
            else setGroups(mark);
            await loadBots();
          },
          // The override stays until the last queued change for this chat is done.
          () =>
            setUnreadOverrides((current) => {
              const next = new Map(current);
              next.delete(key);
              return next;
            }),
        ).catch((err) => {
          // A change from a session that has since ended is dropped quietly.
          if (session !== currentSessionGeneration()) return;
          Alert.alert(t`Could not update chat`, errorText(err, t`Try again.`));
        });
        return;
      }
      // The row goes at the tap. A failure puts it back where it was; a success drops it here
      // too, so the row stays gone even if the reload after it fails.
      if (action === "archive") {
        const key = unreadOverrideKey(kind, chat.id);
        const settle = () =>
          setArchiving((current) => {
            const next = new Set(current);
            next.delete(key);
            return next;
          });
        setArchiving((current) => new Set(current).add(key));
        try {
          await chatRpc(chat.spaceId, `${kind}s/archive`, chatTarget(kind, chat.id));
          const others = <T extends { id: string }>(chats: T[]) =>
            chats.filter((item) => item.id !== chat.id);
          if (kind === "bot") setBots(others);
          else setGroups(others);
          setSpaces((current) =>
            current.map((space) =>
              kind === "bot"
                ? { ...space, bots: others(space.bots) }
                : { ...space, groups: others(space.groups) },
            ),
          );
          removeFromSearchInbox(chat.id);
          notifyArchivedChatsChanged();
        } catch (err) {
          settle();
          Alert.alert(
            kind === "bot" ? t`Could not archive bot` : t`Could not update chat`,
            errorText(err, t`Try again.`),
          );
        }
        try {
          await loadBots();
        } finally {
          settle();
        }
        return;
      }
      // The same confirmation as the chat's own menu; the row goes once the server deletes it.
      if (action === "delete") {
        const confirmation = kind === "bot" ? beginDelete() : undefined;
        if (kind === "bot" && !confirmation) return;
        // Capture fails only when the session or server changed; the delete is dropped quietly.
        let requestContext: ApiRequestContext;
        try {
          requestContext = await captureApiRequestContext(chat.spaceId ?? selectedSpaceId());
        } catch {
          confirmation?.finish();
          return;
        }
        // Each confirmed delete is sent, so deleting two groups in a row deletes both.
        if (!confirmation) {
          const send = sendWith(requestContext);
          confirmDeleteGroup(chat, () => {
            void deleteGroup(chat.id, send).then(() => {
              notifyArchivedChatsChanged();
              void loadBots();
            }, alertGroupNotDeleted);
          });
          return;
        }
        void confirmDeleteBot(
          { id: chat.id, name: chat.name },
          (removedGroupIds, recoveryContext) => {
            notifyArchivedChatsChanged();
            void loadBots();
            void leaveDeletedChat(chat.id, removedGroupIds, recoveryContext);
          },
          confirmation.current,
          requestContext,
          confirmation.finish,
        );
        return;
      }
      await updateChat(kind, chat, { pinned: action === "pin" }).catch((err) =>
        Alert.alert(t`Could not update chat`, errorText(err, t`Try again.`)),
      );
    },
    [beginDelete, loadBots, leaveDeletedChat, sendReadState, t, updateChat],
  );
  const botAction = useCallback(
    (action: InboxRowAction, bot: MobileBot | SpaceBot) => void runRowAction("bot", bot, action),
    [runRowAction],
  );
  const groupAction = useCallback(
    (action: InboxRowAction, group: MobileGroup | SpaceGroup) =>
      void runRowAction("group", group, action),
    [runRowAction],
  );
  const createSection = useCallback(
    async (kind: InboxChatKind, chatId: string, name: string, spaceId?: string) => {
      await chatRpc(spaceId, "botSections/create", { [`${kind}Id`]: chatId, name });
      await loadBots();
    },
    [loadBots],
  );
  const renameSection = useCallback(
    async (sectionId: string, name: string, spaceId?: string) => {
      await chatRpc(spaceId, "botSections/update", { sectionId, name });
      await loadBots();
    },
    [loadBots],
  );
  // The iOS row menu changes the chat in place, so failures use the native alert.
  const organizeFromMenu = useCallback(
    (
      kind: InboxChatKind,
      chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup,
      update: BotOrganizationUpdate,
    ) =>
      void updateChat(kind, chat, update).catch((err) =>
        Alert.alert(t`Could not update chat`, errorText(err, t`Try again.`)),
      ),
    [t, updateChat],
  );
  /** Snoozes a chat until `until`, or wakes it with null; its row moves at once. */
  const snoozeChat = useCallback(
    (
      kind: InboxChatKind,
      chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup,
      until: string | null,
    ) => {
      const apply = (value: string | null) => {
        const set = <T extends { id: string; snoozedUntil?: string | null }>(chats: T[]) =>
          chats.map((item) => (item.id === chat.id ? { ...item, snoozedUntil: value } : item));
        if (kind === "bot") setBots(set);
        else setGroups(set);
        setSpaces((current) =>
          current.map((space) =>
            kind === "bot"
              ? { ...space, bots: set(space.bots) }
              : { ...space, groups: set(space.groups) },
          ),
        );
      };
      snoozeQueue(unreadOverrideKey(kind, chat.id), until, chat.snoozedUntil ?? null, {
        send: (value) =>
          chatRpc(chat.spaceId, "threads/snooze", { ...chatTarget(kind, chat.id), until: value }),
        apply,
        settled: (failed) => {
          if (failed) {
            Alert.alert(t`Could not update chat`, errorText(failed.error, t`Try again.`));
          }
          void loadBots().catch(() => undefined);
        },
      });
    },
    [loadBots, snoozeQueue, setBots, setGroups, setSpaces, t],
  );
  /** Renames a section from its heading's menu, with the iOS name prompt. */
  const promptRenameSection = useCallback(
    (section: { id: string; name: string }, spaceId?: string) =>
      promptSectionName({
        title: t`Rename section`,
        cancelLabel: t`Cancel`,
        submitLabel: t`Save`,
        defaultValue: section.name,
        onSubmit: (name) =>
          void renameSection(section.id, name, spaceId).catch((err) =>
            Alert.alert(t`Could not rename section`, errorText(err, t`Try again.`)),
          ),
      }),
    [renameSection, t],
  );

  const editSectionFromMenu = useCallback(
    (
      kind: InboxChatKind,
      chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup,
      mode: "create" | "rename",
      // The chat's own space's sections, which may not be the selected space.
      sections: readonly MobileBotSection[],
    ) => {
      const current =
        mode === "rename" ? sections.find((section) => section.id === chat.sectionId) : null;
      if (mode === "rename" && !current) return;
      if (current) {
        promptRenameSection(current, chat.spaceId);
        return;
      }
      promptSectionName({
        title: t`New section`,
        cancelLabel: t`Cancel`,
        submitLabel: t`Create`,
        onSubmit: (name) =>
          void createSection(kind, chat.id, name, chat.spaceId).catch((err) =>
            Alert.alert(t`Could not update chat`, errorText(err, t`Try again.`)),
          ),
      });
    },
    [createSection, promptRenameSection, t],
  );

  const deleteSection = useCallback(
    (section: { id: string; name: string }) => {
      confirmDeleteSection(section, () => {
        void (async () => {
          try {
            await rpc("botSections/remove", { sectionId: section.id });
            await loadBots();
          } catch (err) {
            Alert.alert(t`Could not delete section`, errorText(err, t`Try again.`));
          }
        })();
      });
    },
    [loadBots, t],
  );
  // The order the list shows now, so quick taps in a row build on each other.
  const sectionOrder = useRef(botSections);
  sectionOrder.current = botSections;
  // The newest order per space, kept with the space it was made in: a move made just before a
  // switch is still saved there, and does not replace another space's queued order.
  const pendingSectionOrder = useRef(new Map<string, string[]>());
  const savingSectionOrder = useRef(false);
  // One save at a time with only the newest order kept, so a slow first answer cannot land
  // after a later one and leave the server on the older order.
  const flushSectionOrder = useCallback(async () => {
    if (savingSectionOrder.current) return;
    savingSectionOrder.current = true;
    try {
      for (;;) {
        const next = pendingSectionOrder.current.entries().next();
        if (next.done) break;
        const [spaceKey, sectionIds] = next.value;
        pendingSectionOrder.current.delete(spaceKey);
        try {
          // Headers for the space the order was made in, whatever is selected by now.
          const requestContext = await captureApiRequestContext(spaceKey || null);
          await rpc(
            "botSections/reorder",
            { sectionIds },
            { requestContext, skipSpaceAuthRecovery: spaceKey !== (selectedSpaceId() ?? "") },
          );
          const known = sectionTruth.current.confirmed.get(spaceKey) ?? [];
          const byId = new Map(known.map((section) => [section.id, section]));
          sectionTruth.current.confirmed.set(
            spaceKey,
            sectionIds.flatMap((id) => byId.get(id) ?? []),
          );
        } catch (err) {
          // Back to what the server last confirmed at once, so a read that fails cannot leave
          // the refused order on screen; a newer move queued meanwhile is kept and saved.
          const confirmed = sectionTruth.current.confirmed.get(spaceKey);
          if (
            confirmed &&
            !pendingSectionOrder.current.has(spaceKey) &&
            spaceKey === (selectedSpaceId() ?? "")
          ) {
            sectionOrder.current = confirmed;
            setBotSections(confirmed);
          }
          Alert.alert(t`Could not move section`, errorText(err, t`Try again.`));
        } finally {
          if (!pendingSectionOrder.current.has(spaceKey)) sectionSaves.current.delete(spaceKey);
        }
      }
    } finally {
      savingSectionOrder.current = false;
    }
    // A read while a save is on its way would undo that move; the last save settles the list.
    await bestEffort("re-read the roster after a section move", loadBots());
  }, [loadBots, sectionSaves, sectionTruth, setBotSections, t]);
  /** Moves a section of a space one place up or down; the list changes at once. */
  const moveSection = useCallback(
    (sectionId: string, offset: -1 | 1, spaceId?: string) => {
      const current = sectionOrder.current;
      const index = current.findIndex((section) => section.id === sectionId);
      if (index < 0 || !current[index + offset]) return Promise.resolve();
      const next = [...current];
      next.splice(index + offset, 0, ...next.splice(index, 1));
      sectionOrder.current = next;
      setBotSections(next);
      const spaceKey = spaceId ?? selectedSpaceId() ?? "";
      // A list that came from the device's saved inbox, not a load, is what the server had then.
      if (!sectionTruth.current.confirmed.has(spaceKey)) {
        sectionTruth.current.confirmed.set(spaceKey, current);
      }
      sectionTruth.current.moves += 1;
      sectionSaves.current.add(spaceKey);
      pendingSectionOrder.current.set(
        spaceKey,
        next.map((section) => section.id),
      );
      return flushSectionOrder();
    },
    [flushSectionOrder, sectionSaves, sectionTruth, setBotSections],
  );
  return {
    unreadOverrides,
    archiving,
    moveSection,
    updateChat,
    runRowAction,
    botAction,
    groupAction,
    createSection,
    renameSection,
    organizeFromMenu,
    editSectionFromMenu,
    promptRenameSection,
    deleteSection,
    snoozeChat,
  };
}
