import { isServerUnreachable } from "@autobots/core/user-error";
import { botRemovalWarning } from "@autobots/i18n/bot-removal";
import { ph, t } from "@lingui/core/macro";
import { Alert } from "react-native";
import type { ApiRequestContext } from "../api/api";
import { captureApiRequestContext, rpc } from "../api/api";
import { currentSessionAccountGeneration, currentSessionGeneration } from "../api/session";
import { errorText } from "../api/user-error";
import { notifyArchivedChatsChanged } from "../inbox/archived/archived-chats";
import type { SaveSend } from "../query/query";
import { removeFromSearchInbox } from "../search/search-inbox";
import { notifyConversationCleared } from "../thread/conversation-cleared";

// Deletion waits for computer teardown and storage cleanup as well as the database write.
const BOT_DELETE_TIMEOUT_MS = 120_000;
type BotDeleted = (removedGroupIds: readonly string[], recoveryContext?: ApiRequestContext) => void;
type DeletionObserver = {
  session: number;
  onDeleted: BotDeleted;
  requestContext: ApiRequestContext;
};
type DeletionObservers = Map<() => boolean, DeletionObserver>;
type PendingDeletion = { spaceId: string | undefined; observers: DeletionObservers };
const pendingDeletions = new Map<number, ReadonlyMap<string, PendingDeletion>>();
const deletionListeners = new Set<() => void>();
let deletionHistory:
  | {
      account: number;
      latest: number;
      startedBySpace: Map<string | undefined, number>;
      uncertainByBot: Map<string, string | undefined>;
    }
  | undefined;

export function pendingBotDeletions():
  | ReadonlyMap<string, Pick<PendingDeletion, "spaceId">>
  | undefined {
  return pendingDeletions.get(currentSessionAccountGeneration());
}

export function spacesMayShareGroups(first: string | undefined, second: string | undefined) {
  return first === undefined || second === undefined || first === second;
}

export function hasPendingBotDeletion() {
  return Boolean(pendingBotDeletions()?.size);
}

export function subscribeBotDeletion(listener: () => void) {
  deletionListeners.add(listener);
  return () => {
    deletionListeners.delete(listener);
  };
}

export async function confirmDeleteBot(
  bot: { id: string; name: string },
  onDeleted: BotDeleted,
  // False once the screen that asked has gone, so a late failure doesn't alert elsewhere.
  current: () => boolean = () => true,
  requestContext?: ApiRequestContext,
  onConfirmationClosed: () => void = () => {},
) {
  try {
    requestContext ??= await captureApiRequestContext();
  } catch (error) {
    if (current()) Alert.alert(t`Could not delete bot`, errorText(error, t`Try again.`));
    onConfirmationClosed();
    return;
  }
  const session = currentSessionGeneration();
  const account = currentSessionAccountGeneration();
  const observer: DeletionObserver = { session, onDeleted, requestContext };
  const accountCurrent = () => account === currentSessionAccountGeneration();
  const contextCurrent = () =>
    session === currentSessionGeneration() &&
    (requestContext.sessionGeneration === undefined ||
      requestContext.sessionGeneration === session);
  function canStartDeletion() {
    if (!current() || !contextCurrent()) {
      onConfirmationClosed();
      return false;
    }
    // A reopened screen can update from the outcome of the in-flight delete.
    const observers = pendingDeletions.get(account)?.get(bot.id)?.observers;
    if (!observers) return true;
    if (observers.get(current)?.session !== session) observers.set(current, observer);
    onConfirmationClosed();
    return false;
  }
  if (!canStartDeletion()) return;

  if (deletionHistory?.account !== account)
    deletionHistory = { account, latest: 0, startedBySpace: new Map(), uncertainByBot: new Map() };
  const history = deletionHistory;
  const spaceId = requestContext.headers["x-autobots-space-id"];
  const hasUncertainDeletion = () =>
    [...history.uncertainByBot.values()].some((space) => spacesMayShareGroups(spaceId, space));
  const deletionRevision = () =>
    spaceId === undefined
      ? history.latest
      : Math.max(
          history.startedBySpace.get(spaceId) ?? 0,
          history.startedBySpace.get(undefined) ?? 0,
        );

  // Native alerts cannot update their message: resolve the preview before opening one.
  const previewRevision = deletionRevision();
  const overlappingDelete = [...(pendingDeletions.get(account)?.values() ?? [])].some((deletion) =>
    spacesMayShareGroups(spaceId, deletion.spaceId),
  );
  const genericWarning = botRemovalWarning(null);
  let groupWarning = "";
  try {
    const groups = await rpc(
      "bots/removePreview",
      { botId: bot.id },
      { requestContext, skipSpaceAuthRecovery: true },
    );
    groupWarning = botRemovalWarning(groups);
  } catch {
    groupWarning = genericWarning;
  }

  if (!canStartDeletion()) return;

  const remove = async (deleteMemories: boolean, warnedAboutOtherGroups: boolean) => {
    if (!canStartDeletion()) return;
    // A different bot can change group membership while this alert is open.
    if (
      !warnedAboutOtherGroups &&
      (previewRevision !== deletionRevision() || hasUncertainDeletion())
    ) {
      showConfirmation(true);
      return;
    }
    const pending = new Map(pendingDeletions.get(account));
    const observers: DeletionObservers = new Map([[current, observer]]);
    pending.set(bot.id, { spaceId, observers });
    pendingDeletions.set(account, pending);
    history.latest += 1;
    history.startedBySpace.set(spaceId, history.latest);
    // The dialog has closed. The request is now guarded by the bot ID.
    onConfirmationClosed();
    for (const listener of deletionListeners) listener();
    try {
      const result = await rpc(
        "bots/remove",
        { botId: bot.id, deleteMemories },
        { requestContext, skipSpaceAuthRecovery: true, timeoutMs: BOT_DELETE_TIMEOUT_MS },
      );
      if (!accountCurrent()) return;
      history.uncertainByBot.delete(bot.id);
      removeFromSearchInbox(bot.id);
      const removedGroupIds = result.removedGroupIds ?? [];
      for (const [active, listener] of observers) {
        // Keep the initiating caller's refresh even if its screen lost focus.
        if (listener.session !== currentSessionGeneration() || (listener !== observer && !active()))
          continue;
        if (result.alreadyRemoved) listener.onDeleted(removedGroupIds, listener.requestContext);
        else listener.onDeleted(removedGroupIds);
      }
    } catch (error) {
      if (accountCurrent()) {
        // The server can finish deleting after we lose the response.
        if (isServerUnreachable(error)) history.uncertainByBot.set(bot.id, spaceId);
        if (
          [...observers].some(
            ([active, listener]) => listener.session === currentSessionGeneration() && active(),
          )
        )
          Alert.alert(t`Could not delete bot`, errorText(error, t`Try again.`));
      }
    } finally {
      const remaining = new Map(pendingDeletions.get(account));
      remaining.delete(bot.id);
      if (remaining.size) pendingDeletions.set(account, remaining);
      else pendingDeletions.delete(account);
      for (const listener of deletionListeners) listener();
    }
  };

  function showConfirmation(warnAboutOtherGroups: boolean) {
    Alert.alert(
      t`Delete ${ph({ name: bot.name })}?`,
      [
        warnAboutOtherGroups ? genericWarning : groupWarning,
        t`Its conversation, files, and routines will be permanently deleted. What should happen to its memories?`,
      ]
        .filter(Boolean)
        .join("\n\n"),
      [
        { text: t`Cancel`, style: "cancel", onPress: onConfirmationClosed },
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
      { onDismiss: onConfirmationClosed },
    );
  }

  showConfirmation(
    overlappingDelete ||
      hasUncertainDeletion() ||
      groupWarning === genericWarning ||
      previewRevision !== deletionRevision(),
  );
}

/** Asks before deleting a group; `onConfirm` deletes it, with `deleteGroup`. */
export function confirmDeleteGroup(group: { name: string }, onConfirm: () => void) {
  Alert.alert(t`Delete ${ph({ name: group.name })}?`, t`Bots and their own chats stay.`, [
    { text: t`Cancel`, style: "cancel" },
    { text: t`Delete`, style: "destructive", onPress: onConfirm },
  ]);
}

/** Deletes a group through the caller's client, then takes it out of search. */
export async function deleteGroup(groupId: string, send: SaveSend): Promise<void> {
  await send("groups/remove", { groupId });
  removeFromSearchInbox(groupId);
}

/** Says a group could not be deleted. */
export function alertGroupNotDeleted(error: unknown) {
  Alert.alert(t`Could not delete group`, errorText(error, t`Try again.`));
}

export async function restoreArchivedBot(botId: string): Promise<void> {
  await rpc("bots/restore", { botId });
}

export async function archiveBot(botId: string): Promise<void> {
  await rpc("bots/archive", { botId });
  removeFromSearchInbox(botId);
  notifyArchivedChatsChanged();
}

export function confirmClearConversation(botId: string) {
  Alert.alert(
    t`Clear conversation?`,
    t`This removes every message and stops current work. The bot, computer, memory, and routines are kept.`,
    [
      { text: t`Cancel`, style: "cancel" },
      {
        text: t`Clear`,
        style: "destructive",
        onPress: () =>
          void rpc("threads/clear", { botId })
            .then(() => notifyConversationCleared(botId))
            .catch((error: unknown) =>
              Alert.alert(t`Could not clear conversation`, errorText(error, t`Try again.`)),
            ),
      },
    ],
  );
}
