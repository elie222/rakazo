import { ph, t } from "@lingui/core/macro";
import { errorCode, isServerUnreachable } from "@rakazo/core/user-error";
import { botRemovalWarning } from "@rakazo/i18n/bot-removal";
import { bestEffort } from "@rakazo/logging/best-effort";
import { Alert } from "react-native";
import type { ApiRequestContext } from "../api/api";
import { captureApiRequestContext, rpc } from "../api/api";
import { currentSessionGeneration } from "../api/session";
import { errorText } from "../api/user-error";
import { notifyArchivedChatsChanged } from "../inbox/archived/archived-chats";
import type { SaveSend } from "../query/query";
import { removeFromSearchInbox } from "../search/search-inbox";
import { notifyConversationCleared } from "../thread/conversation-cleared";

// Deletion waits for computer teardown and storage cleanup as well as the database write.
const BOT_DELETE_TIMEOUT_MS = 120_000;
type BotDeleted = (removedGroupIds: readonly string[], recoveryContext?: ApiRequestContext) => void;
type DeletionObservers = Map<() => boolean, BotDeleted>;
type DeletionTarget = { spaceId: string | undefined };
type PendingDeletion = DeletionTarget & { observers: DeletionObservers };
const pendingDeletions = new Map<number, ReadonlyMap<string, PendingDeletion>>();
const deletionListeners = new Set<() => void>();
let deletionHistory:
  | {
      session: number;
      latest: number;
      startedBySpace: Map<string | undefined, number>;
      uncertainByBot: ReadonlyMap<string, DeletionTarget>;
    }
  | undefined;

export function pendingBotDeletions(): ReadonlyMap<string, DeletionTarget> | undefined {
  return pendingDeletions.get(currentSessionGeneration());
}

export function uncertainBotDeletions(): ReadonlyMap<string, DeletionTarget> | undefined {
  if (deletionHistory?.session === currentSessionGeneration())
    return deletionHistory.uncertainByBot;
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

/** A fresh archive visit can confirm a timed-out delete even if the bot is no longer visible. */
export async function reconcileUncertainBotDeletions(signal: AbortSignal) {
  const history = deletionHistory;
  const uncertain = uncertainBotDeletions();
  if (!history || !uncertain?.size) return;
  const context = await bestEffort(
    "capture bot deletion status context",
    captureApiRequestContext(),
  );
  if (!context || signal.aborted || history.session !== currentSessionGeneration()) return;
  const { "x-rakazo-space-id": _selectedSpace, ...headers } = context.headers;
  const missing = await Promise.all(
    [...uncertain].map(async ([botId, { spaceId }]) => {
      try {
        await rpc(
          "bots/removePreview",
          { botId },
          {
            signal,
            requestContext: {
              ...context,
              headers:
                spaceId === undefined ? headers : { ...headers, "x-rakazo-space-id": spaceId },
            },
            skipSpaceAuthRecovery: true,
          },
        );
      } catch (error) {
        if (errorCode(error) === "NOT_FOUND") return botId;
      }
      return undefined;
    }),
  );
  if (signal.aborted || history.session !== currentSessionGeneration()) return;
  const remaining = new Map(history.uncertainByBot);
  for (const botId of missing) {
    if (botId && remaining.get(botId) === uncertain.get(botId)) remaining.delete(botId);
  }
  if (remaining.size === history.uncertainByBot.size) return;
  history.uncertainByBot = remaining;
  for (const listener of deletionListeners) listener();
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
    const observers = pendingDeletions.get(session)?.get(bot.id)?.observers;
    if (!observers) return true;
    if (!observers.has(current)) observers.set(current, onDeleted);
    onConfirmationClosed();
    return false;
  }
  if (!canStartDeletion()) return;

  if (deletionHistory?.session !== session)
    deletionHistory = { session, latest: 0, startedBySpace: new Map(), uncertainByBot: new Map() };
  const history = deletionHistory;
  const spaceId = requestContext.headers["x-rakazo-space-id"];
  const hasUncertainDeletion = () =>
    [...history.uncertainByBot.values()].some((deletion) =>
      spacesMayShareGroups(spaceId, deletion.spaceId),
    );
  const deletionRevision = () =>
    spaceId === undefined
      ? history.latest
      : Math.max(
          history.startedBySpace.get(spaceId) ?? 0,
          history.startedBySpace.get(undefined) ?? 0,
        );

  // Native alerts cannot update their message: resolve the preview before opening one.
  const previewRevision = deletionRevision();
  const overlappingDelete = [...(pendingDeletions.get(session)?.values() ?? [])].some((deletion) =>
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
    const pending = new Map(pendingDeletions.get(session));
    const observers: DeletionObservers = new Map([[current, onDeleted]]);
    pending.set(bot.id, { spaceId, observers });
    pendingDeletions.set(session, pending);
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
      if (!contextCurrent()) return;
      if (history.uncertainByBot.has(bot.id)) {
        const remaining = new Map(history.uncertainByBot);
        remaining.delete(bot.id);
        history.uncertainByBot = remaining;
      }
      removeFromSearchInbox(bot.id);
      const removedGroupIds = result.removedGroupIds ?? [];
      for (const [active, deleted] of observers) {
        // Keep the initiating caller's refresh even if its screen lost focus.
        if (active !== current && !active()) continue;
        if (result.alreadyRemoved) deleted(removedGroupIds, requestContext);
        else deleted(removedGroupIds);
      }
    } catch (error) {
      if (contextCurrent()) {
        // The server can finish deleting after we lose the response.
        if (isServerUnreachable(error))
          history.uncertainByBot = new Map(history.uncertainByBot).set(bot.id, { spaceId });
        if ([...observers.keys()].some((active) => active()))
          Alert.alert(t`Could not delete bot`, errorText(error, t`Try again.`));
      }
    } finally {
      const remaining = new Map(pendingDeletions.get(session));
      remaining.delete(bot.id);
      if (remaining.size) pendingDeletions.set(session, remaining);
      else pendingDeletions.delete(session);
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
