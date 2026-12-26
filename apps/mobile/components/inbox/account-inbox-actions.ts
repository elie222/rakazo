import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { SpaceBot, SpaceGroup } from "@rakazo/contracts";
import { botRemovalWarning } from "@rakazo/i18n/bot-removal";
import { Alert } from "react-native";
import { currentApiBase } from "../../lib/api/api";
import type { MobileBot, MobileBotSection, MobileGroup } from "../../lib/api/mobile-types";
import type { ParkedAccount } from "../../lib/api/server-sessions";
import {
  currentSessionAccount,
  loadServerSession,
  parkedAccounts,
} from "../../lib/api/server-sessions";
import { sessionRpc } from "../../lib/api/session-request";
import { inboxCache } from "../../lib/inbox/inbox-cache";
import { notifyInboxChanged } from "../../lib/inbox/inbox-changes";
import type { InboxSpace } from "../../lib/inbox/inbox-spaces";
import type { InboxChatKind, InboxRowAction } from "../../lib/inbox/inbox-swipe";
import { chatTarget } from "../../lib/inbox/inbox-swipe";
import type { ParkedChatActionDeps } from "../../lib/inbox/parked-chat-actions";
import {
  patchSpaceChat,
  runParkedChatMutation,
  runParkedSectionMutation,
} from "../../lib/inbox/parked-chat-actions";
import { promptSectionName } from "../../lib/inbox/sections/section-name-prompt";
import { accountKey } from "../../lib/preferences/all-accounts";
import { queryClient } from "../../lib/query/query";
import { accountServer } from "./account-switching";
import type { BotOrganizationUpdate } from "./bot-organize-modal";

const BOT_DELETE_TIMEOUT_MS = 120_000;

type ParkedDeleteState = {
  pending: Map<string, string>;
  latest: number;
  bySpace: Map<string, number>;
  uncertain: Map<string, string>;
};

const parkedDeleteStates = new Map<string, ParkedDeleteState>();

function getParkedDeleteState(key: string): ParkedDeleteState {
  let state = parkedDeleteStates.get(key);
  if (!state) {
    state = { pending: new Map(), latest: 0, bySpace: new Map(), uncertain: new Map() };
    parkedDeleteStates.set(key, state);
  }
  return state;
}

function sameOrUnknownSpace(first: string, second: string): boolean {
  return !first || !second || first === second;
}

function spaceDeleteRevision(state: ParkedDeleteState, spaceId: string): number {
  if (!spaceId) return state.latest;
  return Math.max(state.bySpace.get(spaceId) ?? 0, state.bySpace.get("") ?? 0);
}

const parkedActionDeps: ParkedChatActionDeps = {
  loadServerSession,
  parkedAccounts,
  serverFor: accountServer,
  sessionRpc: (...args) => sessionRpc(...args),
  isActiveAccount: (account) =>
    currentApiBase() === account.apiBase &&
    currentSessionAccount(account.apiBase)?.userId === account.userId,
  cancelQuery: (queryKey) => queryClient.cancelQueries({ queryKey }),
  patchQueryData: (queryKey, patch) => {
    queryClient.setQueryData<Pick<InboxSpace, "bots" | "groups"> | null>(queryKey, (current) =>
      patchSpaceChat(current, patch),
    );
    const [, apiBase, userId] = queryKey;
    inboxCache.patchAccountChat({ apiBase, userId }, patch);
  },
  invalidateQuery: (queryKey) => queryClient.invalidateQueries({ queryKey }),
  notifyInboxChanged,
};

function accountStillRelevant(account: Pick<ParkedAccount, "apiBase" | "userId">): boolean {
  return (
    parkedAccounts().some(
      (entry) => entry.apiBase === account.apiBase && entry.userId === account.userId,
    ) || parkedActionDeps.isActiveAccount(account)
  );
}

/** Unified chat and section actions for any non-active account in the mobile inbox. */
export function useParkedAccountActions(canAct: () => boolean) {
  const { t } = useLingui();

  async function reportFailure(
    account: ParkedAccount,
    title: string,
    error: string | undefined,
    alertOnError: boolean,
  ) {
    const message = error ?? t`Try again.`;
    if (alertOnError) {
      if (accountStillRelevant(account)) Alert.alert(title, message);
    } else {
      throw new Error(message);
    }
  }

  async function organizeChat(
    account: ParkedAccount,
    spaceId: string,
    kind: InboxChatKind,
    chatId: string,
    update: BotOrganizationUpdate,
    { alertOnError = true }: { alertOnError?: boolean } = {},
  ) {
    if (!canAct()) return;
    const result = await runParkedChatMutation(
      {
        account,
        spaceId,
        kind,
        chatId,
        patch: { type: "update", kind, chatId, update },
        proc: `${kind}s/update`,
        body: { ...chatTarget(kind, chatId), ...update },
      },
      parkedActionDeps,
    );
    if (!result.ok) {
      await reportFailure(account, t`Could not update chat`, result.error, alertOnError);
    }
  }

  async function snoozeChat(
    account: ParkedAccount,
    spaceId: string,
    kind: InboxChatKind,
    chatId: string,
    until: string | null,
    { alertOnError = true }: { alertOnError?: boolean } = {},
  ) {
    if (!canAct()) return;
    const result = await runParkedChatMutation(
      {
        account,
        spaceId,
        kind,
        chatId,
        patch: { type: "update", kind, chatId, update: { snoozedUntil: until } },
        proc: "threads/snooze",
        body: { ...chatTarget(kind, chatId), until },
      },
      parkedActionDeps,
    );
    if (!result.ok) {
      await reportFailure(account, t`Could not update chat`, result.error, alertOnError);
    }
  }

  async function deleteChat(
    account: ParkedAccount,
    spaceId: string,
    kind: InboxChatKind,
    chat: Pick<MobileBot | MobileGroup | SpaceBot | SpaceGroup, "id" | "name">,
  ) {
    if (!canAct()) return;
    if (kind === "group") {
      Alert.alert(t`Delete ${ph({ name: chat.name })}?`, t`Bots and their own chats stay.`, [
        { text: t`Cancel`, style: "cancel" },
        {
          text: t`Delete`,
          style: "destructive",
          onPress: () =>
            void runParkedChatMutation(
              {
                account,
                spaceId,
                kind: "group",
                chatId: chat.id,
                patch: { type: "remove", kind: "group", chatId: chat.id },
                proc: "groups/remove",
                body: { groupId: chat.id },
              },
              parkedActionDeps,
            ).then((result) => {
              if (!result.ok && accountStillRelevant(account)) {
                Alert.alert(t`Could not delete group`, result.error ?? t`Try again.`);
              }
            }),
        },
      ]);
      return;
    }
    const kept = await loadServerSession(account.apiBase, account.userId);
    if (!kept.ok || !kept.value || !parkedAccounts().includes(account)) return;
    const writeSpaceId = spaceId || kept.value.spaceId;
    const state = getParkedDeleteState(accountKey(account));
    if (state.pending.has(chat.id)) return;
    const hasOverlap = () =>
      [...state.pending.values()].some((pendingSpace) =>
        sameOrUnknownSpace(writeSpaceId, pendingSpace),
      );
    const hasUncertain = () =>
      [...state.uncertain.values()].some((uncertainSpace) =>
        sameOrUnknownSpace(writeSpaceId, uncertainSpace),
      );
    const previewRevision = spaceDeleteRevision(state, writeSpaceId);
    const overlappingAtStart = hasOverlap();
    const genericWarning = botRemovalWarning(null);
    let groupWarning = genericWarning;
    if (!overlappingAtStart && !hasUncertain()) {
      const preview = await sessionRpc<readonly { name: string; willBeDeleted: boolean }[]>(
        { ...accountServer(account), token: kept.value.token },
        writeSpaceId,
        "bots/removePreview",
        { botId: chat.id },
        { expectJson: true },
      );
      if (preview.ok && Array.isArray(preview.data)) {
        groupWarning = botRemovalWarning(preview.data);
      }
    }
    if (state.pending.has(chat.id) || !parkedAccounts().includes(account)) return;

    const remove = async (deleteMemories: boolean, warnedAboutOtherGroups: boolean) => {
      if (state.pending.has(chat.id) || !parkedAccounts().includes(account)) return;
      // Another bot deletion in this Space can change group membership while the alert is open.
      if (
        !warnedAboutOtherGroups &&
        (previewRevision !== spaceDeleteRevision(state, writeSpaceId) ||
          hasOverlap() ||
          hasUncertain())
      ) {
        showConfirmation(true);
        return;
      }
      state.pending.set(chat.id, writeSpaceId);
      state.latest += 1;
      state.bySpace.set(writeSpaceId, state.latest);
      try {
        const result = await runParkedChatMutation(
          {
            account,
            spaceId: writeSpaceId,
            kind: "bot",
            chatId: chat.id,
            patch: { type: "remove", kind: "bot", chatId: chat.id },
            proc: "bots/remove",
            body: { botId: chat.id, deleteMemories },
            timeoutMs: BOT_DELETE_TIMEOUT_MS,
          },
          parkedActionDeps,
        );
        if (result.ok) {
          state.uncertain.delete(chat.id);
        } else {
          // A transport/timeout failure (no server message) may still complete server-side.
          if (!result.error) state.uncertain.set(chat.id, writeSpaceId);
          if (accountStillRelevant(account)) {
            Alert.alert(t`Could not delete bot`, result.error ?? t`Try again.`);
          }
        }
      } finally {
        state.pending.delete(chat.id);
      }
    };

    function showConfirmation(warnAboutOtherGroups: boolean) {
      Alert.alert(
        t`Delete ${ph({ name: chat.name })}?`,
        [
          warnAboutOtherGroups ? genericWarning : groupWarning,
          t`Its conversation, files, and routines will be permanently deleted. What should happen to its memories?`,
        ]
          .filter(Boolean)
          .join("\n\n"),
        [
          { text: t`Cancel`, style: "cancel" },
          {
            text: t`Keep memories`,
            style: "destructive",
            onPress: () => void remove(false, warnAboutOtherGroups),
          },
          {
            text: t`Delete memories too`,
            style: "destructive",
            onPress: () => void remove(true, warnAboutOtherGroups),
          },
        ],
      );
    }

    showConfirmation(
      overlappingAtStart ||
        hasUncertain() ||
        groupWarning === genericWarning ||
        previewRevision !== spaceDeleteRevision(state, writeSpaceId),
    );
  }

  async function runChatAction(
    account: ParkedAccount,
    spaceId: string,
    kind: InboxChatKind,
    chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup,
    action: InboxRowAction,
  ) {
    if (!canAct()) return;
    if (action === "delete") {
      await deleteChat(account, spaceId, kind, chat);
      return;
    }
    if (action === "pin" || action === "unpin") {
      await organizeChat(account, spaceId, kind, chat.id, { pinned: action === "pin" });
      return;
    }
    if (action === "read" || action === "unread") {
      const unread = action === "unread";
      const result = await runParkedChatMutation(
        {
          account,
          spaceId,
          kind,
          chatId: chat.id,
          patch: { type: "update", kind, chatId: chat.id, update: { unread } },
          proc: unread ? "threads/markUnread" : "threads/markRead",
          body: chatTarget(kind, chat.id),
        },
        parkedActionDeps,
      );
      if (!result.ok) {
        await reportFailure(account, t`Could not update chat`, result.error, true);
      }
      return;
    }
    if (action === "archive") {
      const result = await runParkedChatMutation(
        {
          account,
          spaceId,
          kind,
          chatId: chat.id,
          patch: { type: "remove", kind, chatId: chat.id },
          proc: `${kind}s/archive`,
          body: chatTarget(kind, chat.id),
        },
        parkedActionDeps,
      );
      if (!result.ok) {
        await reportFailure(
          account,
          kind === "bot" ? t`Could not archive bot` : t`Could not update chat`,
          result.error,
          true,
        );
      }
    }
  }

  async function createSection(
    account: ParkedAccount,
    spaceId: string,
    kind: InboxChatKind,
    chatId: string,
    name: string,
    { alertOnError = false }: { alertOnError?: boolean } = {},
  ) {
    const result = await runParkedSectionMutation(
      { account, spaceId, proc: "botSections/create", body: { [`${kind}Id`]: chatId, name } },
      parkedActionDeps,
    );
    if (!result.ok) {
      await reportFailure(account, t`Could not update chat`, result.error, alertOnError);
    }
  }

  async function renameSection(
    account: ParkedAccount,
    spaceId: string,
    sectionId: string,
    name: string,
    { alertOnError = false }: { alertOnError?: boolean } = {},
  ) {
    const result = await runParkedSectionMutation(
      { account, spaceId, proc: "botSections/update", body: { sectionId, name } },
      parkedActionDeps,
    );
    if (!result.ok) {
      await reportFailure(account, t`Could not rename section`, result.error, alertOnError);
    }
  }

  async function deleteSection(
    account: ParkedAccount,
    spaceId: string,
    sectionId: string,
    { alertOnError = false }: { alertOnError?: boolean } = {},
  ) {
    const result = await runParkedSectionMutation(
      { account, spaceId, proc: "botSections/remove", body: { sectionId } },
      parkedActionDeps,
    );
    if (!result.ok) {
      await reportFailure(account, t`Could not delete section`, result.error, alertOnError);
    }
  }

  function editSectionFromMenu(
    account: ParkedAccount,
    spaceId: string,
    kind: InboxChatKind,
    chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup,
    mode: "create" | "rename",
    sections: readonly MobileBotSection[],
  ) {
    const currentSection =
      mode === "rename" ? sections.find((section) => section.id === chat.sectionId) : null;
    if (mode === "rename" && !currentSection) return;
    if (currentSection) {
      promptSectionName({
        title: t`Rename section`,
        cancelLabel: t`Cancel`,
        submitLabel: t`Save`,
        defaultValue: currentSection.name,
        onSubmit: (name) =>
          void renameSection(account, spaceId, currentSection.id, name, { alertOnError: true }),
      });
      return;
    }
    promptSectionName({
      title: t`New section`,
      cancelLabel: t`Cancel`,
      submitLabel: t`Create`,
      onSubmit: (name) =>
        void createSection(account, spaceId, kind, chat.id, name, { alertOnError: true }),
    });
  }

  return {
    runChatAction,
    organizeChat,
    snoozeChat,
    createSection,
    renameSection,
    deleteSection,
    editSectionFromMenu,
  };
}
