import { useLingui } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { Bot, Routine, ThinkingLevel, ThreadSnapshot } from "@rakazo/contracts";
import { isIdentityConfirmationRequired } from "@rakazo/contracts";
import {
  cronFromPreset,
  localTimezone,
  routineCanEnd,
  routineComputerUpdate,
  routineCopy,
  routineDraftEndsAt,
  routineEndUpdate,
  routinePreferenceUpdate,
  zonedDateTime,
} from "@rakazo/core";
import type { BotChatConnection } from "@rakazo/core/messaging-providers";
import { botChatApps, routineMessagingApp } from "@rakazo/core/messaging-providers";
import { toast } from "@rakazo/ui-web";
import type { ComponentProps, Dispatch, RefObject, SetStateAction } from "react";
import { useCallback, useMemo, useRef, useState } from "react";
import { REVEAL_MS } from "../../components/vault/VaultItemDetail";
import { parseModelOptionKey } from "../../lib/models/model-catalog";
import type { createSpaceRpc } from "../../lib/query/rpc";
import { sharedInflight } from "../../lib/query/shared-inflight";
import { errorCode, errorText } from "../../lib/query/user-error";
import { appBotInboundUrl } from "../../lib/routines/inbound-url";
import type { RoutineDraftState } from "../../lib/routines/routine-draft";
import {
  draftStateFromRoutine,
  emptyRoutineDraftState,
  eventFiltersFromDraft,
  routineDefaults,
  routineDraftEventTriggered,
  routineNeedsOneShotArm,
  subscriptionsFromDraft,
  watchFromDraft,
} from "../../lib/routines/routine-draft";
import type { RoutineEditor } from "../routines/RoutineEditor";
import type { Panel } from "./right-panel-state";

export function useRoutineEditor({
  rpc,
  active,
  activeBotId,
  timezone,
  inboundOrigin,
  setBots,
  refreshThread,
  openGroup,
  setPanel,
  onConnectApps,
  messagingIdentities,
  chatConnections,
  messagingProviders,
}: {
  rpc: ReturnType<typeof createSpaceRpc>;
  active: Bot | undefined;
  activeBotId: RefObject<string | undefined>;
  timezone: string | null | undefined;
  /** The deployment's published inbound origin; unset means the app's own. */
  inboundOrigin?: string;
  /** The person's chat apps and the bots each reaches. */
  messagingIdentities?: BotChatConnection[];
  chatConnections: BotChatConnection[];
  /** The chat apps this server receives now. */
  messagingProviders: string[];
  setBots: Dispatch<SetStateAction<Bot[]>>;
  refreshThread: (botId: string) => Promise<ThreadSnapshot>;
  openGroup: (groupId: string) => void;
  setPanel: (panel: Panel) => void;
  onConnectApps?: () => void;
}) {
  const { t } = useLingui();
  const [routineDraft, setRoutineDraft] = useState<RoutineDraftState>(emptyRoutineDraftState());
  const [revealedWebhookSecrets, setRevealedWebhookSecrets] = useState<
    Record<string, { secret: string; hideAt: number }>
  >({});
  const routineWebhookSecret = (active && revealedWebhookSecrets[active.id]?.secret) || null;
  const nextHide = Object.values(revealedWebhookSecrets).reduce<number | null>(
    (soonest, { hideAt }) => (soonest === null || hideAt < soonest ? hideAt : soonest),
    null,
  );
  const untilNextHide = useMemo(
    () => (nextHide === null ? null : Math.max(nextHide - performance.now(), 0)),
    [nextHide],
  );
  useTimeout(
    () =>
      setRevealedWebhookSecrets((current) =>
        Object.fromEntries(
          Object.entries(current).filter(
            ([, { hideAt }]) => hideAt !== nextHide && hideAt > performance.now(),
          ),
        ),
      ),
    untilNextHide,
    nextHide,
  );
  const [editingRoutine, setEditingRoutine] = useState<Routine | null>(null);
  const [deleteRoutineTarget, setDeleteRoutineTarget] = useState<Routine | null>(null);
  const [savingRoutine, setSavingRoutine] = useState(false);
  const [runningRoutine, setRunningRoutine] = useState(false);
  const [routineError, setRoutineError] = useState<string | null>(null);
  const routineSavePending = useRef(false);
  const webhookSecretProvisionRef = useRef(new Map<string, Promise<void>>());
  // Bumped when a bot's key rotates or the person hides it, so a reveal that started before
  // never shows a revoked key or brings back one they hid.
  const webhookKeyGenerations = useRef(new Map<string, number>());
  const bumpWebhookKeyGeneration = (botId: string) =>
    webhookKeyGenerations.current.set(botId, (webhookKeyGenerations.current.get(botId) ?? 0) + 1);
  // `replace` is the Rotate action; otherwise the server keeps a key the bot already has, and
  // only a new key comes back to show.
  const requestWebhookSecret = (botId: string, replace: boolean) =>
    sharedInflight(webhookSecretProvisionRef.current, `${replace}:${botId}`, async () => {
      const generation = webhookKeyGenerations.current.get(botId) ?? 0;
      const { secret } = replace
        ? await rpc.bots.rotateWebhookSecret({ botId })
        : await rpc.bots.ensureWebhookSecret({ botId });
      // A key made before a rotation that already landed is revoked, so it is never shown.
      const superseded = !replace && (webhookKeyGenerations.current.get(botId) ?? 0) !== generation;
      if (secret && !superseded) {
        bumpWebhookKeyGeneration(botId);
        showWebhookSecret(botId, secret);
      }
      setBots((current) =>
        current.map((bot) => (bot.id === botId ? { ...bot, webhookConfigured: true } : bot)),
      );
    });
  // A key on screen, new or read back, hides again after a while, as the Vault's values do.
  // Each bot's key keeps its own hide time, on a clock a system time change cannot move, and one
  // timer hides whichever is due first, so a late result for one bot never cancels another's.
  function showWebhookSecret(botId: string, secret: string) {
    setRevealedWebhookSecrets((current) => ({
      ...current,
      [botId]: { secret, hideAt: performance.now() + REVEAL_MS },
    }));
  }
  function hideWebhookSecret(botId: string) {
    setRevealedWebhookSecrets((current) => {
      if (!(botId in current)) return current;
      const { [botId]: _hidden, ...rest } = current;
      return rest;
    });
  }
  const webhookErrorText = (error: unknown, fallback: string) =>
    errorCode(error) === "FORBIDDEN"
      ? t`Only the bot's creator can set its webhook key.`
      : errorText(error, fallback);
  const routineSaveRequest = useRef(0);
  async function changeWebhookSecret(targetBotId: string, replace: boolean) {
    const request = routineSaveRequest.current;
    try {
      await requestWebhookSecret(targetBotId, replace);
    } catch (error) {
      if (routineSaveRequest.current !== request || activeBotId.current !== targetBotId) return;
      setRoutineError(webhookErrorText(error, t`Could not create the webhook key`));
    }
  }
  const routineRunPending = useRef(false);
  const addSkillRoutine = useCallback((name: string, prompt: string) => {
    leaveRoutine();
    setRoutineDraft({ ...emptyRoutineDraftState(), name, prompt });
    setRevealedWebhookSecrets({});
    setEditingRoutine(null);
    setPanel("routine");
  }, []);

  function restoreRoutine(routine: Routine | null) {
    leaveRoutine();
    setEditingRoutine(routine);
    setRoutineDraft(routine ? draftStateFromRoutine(routine) : emptyRoutineDraftState());
    setRevealedWebhookSecrets({});
  }
  function startRoutine(routine?: Routine) {
    restoreRoutine(routine ?? null);
    setPanel("routine");
  }
  function resetRoutineTarget() {
    setEditingRoutine(null);
    setDeleteRoutineTarget(null);
  }
  function leaveRoutine() {
    routineSaveRequest.current += 1;
    setRoutineError(null);
  }
  async function runRoutine(routine: Routine, onError: (message: string) => void) {
    if (routineRunPending.current) return;
    routineRunPending.current = true;
    setRunningRoutine(true);
    try {
      const { groupId } = await rpc.routines.testRun({ routineId: routine.id });
      // A group routine runs in its group; follow it there unless they've moved on.
      if (activeBotId.current !== routine.botId) return;
      if (groupId) openGroup(groupId);
      else await refreshThread(routine.botId);
    } catch (error) {
      onError(errorText(error, t`Could not run routine`));
    } finally {
      routineRunPending.current = false;
      setRunningRoutine(false);
    }
  }
  const editorProps = active
    ? ({
        bot: { id: active.id, name: active.name },
        draft: routineDraft,
        onChange: setRoutineDraft,
        editing: editingRoutine,
        timezone: routineDraft.timezone ?? timezone ?? localTimezone(),
        webhook: {
          path: appBotInboundUrl(inboundOrigin, active.id, "webhook"),
          secret: routineWebhookSecret,
          configured: active.webhookConfigured || Boolean(routineWebhookSecret),
        },
        githubPath: appBotInboundUrl(inboundOrigin, active.id, "github"),
        messagingApp: routineMessagingApp(active.id, messagingIdentities),
        messageProviders: botChatApps(active.id, chatConnections, messagingProviders),
        saving: savingRoutine,
        running: runningRoutine,
        error: routineError,
        onBack: () => setPanel("settings"),
        onClose: () => setPanel(null),
        onEnsureWebhook: () => changeWebhookSecret(active.id, false),
        onRotateWebhook: () => changeWebhookSecret(active.id, true),
        onRevealWebhook: async () => {
          const targetBotId = active.id;
          const request = routineSaveRequest.current;
          const generation = webhookKeyGenerations.current.get(targetBotId) ?? 0;
          // A reveal that lands after the person left this routine, or after a rotation, shows nothing.
          const stale = () =>
            routineSaveRequest.current !== request ||
            activeBotId.current !== targetBotId ||
            (webhookKeyGenerations.current.get(targetBotId) ?? 0) !== generation;
          try {
            const { secret } = await rpc.bots.revealWebhookSecret({ botId: targetBotId });
            if (stale()) return;
            showWebhookSecret(targetBotId, secret);
          } catch (error) {
            // The editor asks the person to confirm it's them and tries again.
            if (isIdentityConfirmationRequired(error)) throw error;
            if (stale()) return;
            setRoutineError(
              errorCode(error) === "FORBIDDEN"
                ? t`Only the bot's creator can see its webhook key.`
                : errorText(error, t`Could not show the webhook key`),
            );
          }
        },
        onHideWebhook: () => {
          bumpWebhookKeyGeneration(active.id);
          hideWebhookSecret(active.id);
        },
        onSave: async () => {
          if (routineSavePending.current) return;
          const targetBotId = active.id;
          const targetRoutine = editingRoutine;
          if (targetRoutine && targetRoutine.botId !== targetBotId) return;
          if (
            !routineDraft.schedules.length &&
            !routineDraft.webhookEnabled &&
            !routineDraft.githubEnabled &&
            !routineDraft.messageProvider &&
            !routineDraft.emailSenders &&
            !routineDraft.watch
          ) {
            setRoutineError(t`Add a trigger to run this routine.`);
            return;
          }
          const watchResult = routineDraft.watch ? watchFromDraft(routineDraft.watch) : null;
          if (watchResult && "error" in watchResult) {
            setRoutineError(watchResult.error);
            return;
          }
          const watch = watchResult?.watch ?? null;
          const conditions = eventFiltersFromDraft(routineDraft);
          if ("error" in conditions) {
            setRoutineError(conditions.error);
            return;
          }
          const saveRequest = ++routineSaveRequest.current;
          routineSavePending.current = true;
          setSavingRoutine(true);
          setRoutineError(null);
          try {
            if (
              (routineDraft.webhookEnabled || routineDraft.githubEnabled) &&
              !active.webhookConfigured &&
              !routineWebhookSecret
            ) {
              await requestWebhookSecret(targetBotId, false).catch((error: unknown) => {
                throw new Error(webhookErrorText(error, t`Could not create the webhook key`));
              });
            }
            const crons = routineDraft.schedules.map(cronFromPreset);
            const repeats = routineCanEnd(
              crons,
              watch !== null,
              routineDraftEventTriggered(routineDraft),
            );
            const model = routineDraft.modelKey ? parseModelOptionKey(routineDraft.modelKey) : null;
            const routineModel = {
              modelProvider: model?.provider ?? null,
              modelId: model?.modelId ?? null,
              thinkingLevel: (model && routineDraft.thinkingLevel
                ? routineDraft.thinkingLevel
                : null) as ThinkingLevel | null,
            };
            let saved: Routine;
            if (targetRoutine) {
              const armOneShot = routineNeedsOneShotArm(targetRoutine, crons);
              let runAt: string | undefined;
              if (armOneShot) {
                const current =
                  routineSaveRequest.current === saveRequest && activeBotId.current === targetBotId;
                if (!routineDraft.runAtLocal) {
                  if (current) setRoutineError(t`Add a run time for this one-shot.`);
                  return;
                }
                const parsed = zonedDateTime(routineDraft.runAtLocal, targetRoutine.timezone);
                if (!parsed || parsed.getTime() <= Date.now()) {
                  if (current) setRoutineError(t`Run time must be in the future.`);
                  return;
                }
                runAt = parsed.toISOString();
              }
              const name = routineDraft.name || routineDefaults().name;
              const prompt = routineDraft.prompt || routineDefaults().prompt;
              const hasNonLegacyEventsChange =
                routineDraft.spaceEvents.length > 0 ||
                routineDraft.appTriggers.length > 0 ||
                Boolean(
                  targetRoutine.subscriptions?.some(
                    (sub) => sub.kind === "event" || sub.kind === "app",
                  ),
                );
              const builtSubscriptions = hasNonLegacyEventsChange
                ? subscriptionsFromDraft(routineDraft, conditions.filters)
                : undefined;
              if (builtSubscriptions && "error" in builtSubscriptions) {
                setRoutineError(builtSubscriptions.error);
                return;
              }
              saved = await rpc.routines.update({
                routineId: targetRoutine.id,
                name,
                prompt,
                crons,
                // Send on/off only when this save changes it, so a stale draft cannot undo a
                // disable made elsewhere since the editor opened.
                ...(armOneShot || routineDraft.active !== targetRoutine.active
                  ? { active: armOneShot ? true : routineDraft.active }
                  : {}),
                ...(builtSubscriptions
                  ? { subscriptions: builtSubscriptions.subscriptions }
                  : {
                      webhookEnabled: routineDraft.webhookEnabled,
                      githubEnabled: routineDraft.githubEnabled,
                      messageProvider: routineDraft.messageProvider,
                      emailSenders: routineDraft.emailSenders,
                    }),
                // Sent only when edited: the server drops a removed trigger's condition itself.
                ...(conditions.edited ? { eventFilters: conditions.filters } : {}),
                watch,
                ...routinePreferenceUpdate(routineDraft, targetRoutine),
                ...(routineDraft.inChat !== targetRoutine.inChat
                  ? { inChat: routineDraft.inChat }
                  : {}),
                ...routineComputerUpdate(targetRoutine, {
                  // The fallback prompt is not text the owner saw, so it is never approved.
                  useComputer: routineDraft.useComputer && Boolean(routineDraft.prompt),
                  name,
                  prompt,
                  eventTriggered: routineDraftEventTriggered(routineDraft),
                }),
                ...(routineModel.modelProvider !== targetRoutine.modelProvider ||
                routineModel.modelId !== targetRoutine.modelId ||
                routineModel.thinkingLevel !== targetRoutine.thinkingLevel
                  ? routineModel
                  : {}),
                ...(runAt ? { runAt } : {}),
                ...routineEndUpdate(targetRoutine, routineDraft.endsOn, repeats),
              });
            } else {
              const createTimezone = routineDraft.timezone ?? timezone ?? localTimezone();
              const builtSubscriptions =
                routineDraft.spaceEvents.length > 0 || routineDraft.appTriggers.length > 0
                  ? subscriptionsFromDraft(routineDraft, conditions.filters)
                  : undefined;
              if (builtSubscriptions && "error" in builtSubscriptions) {
                setRoutineError(builtSubscriptions.error);
                return;
              }
              saved = await rpc.routines.create({
                botId: targetBotId,
                name: routineDraft.name || routineDefaults().name,
                prompt: routineDraft.prompt || routineDefaults().prompt,
                crons,
                timezone: createTimezone,
                active: routineDraft.active,
                notify: true,
                ...(builtSubscriptions
                  ? { subscriptions: builtSubscriptions.subscriptions }
                  : {
                      webhookEnabled: routineDraft.webhookEnabled,
                      githubEnabled: routineDraft.githubEnabled,
                      messageProvider: routineDraft.messageProvider,
                      emailSenders: routineDraft.emailSenders,
                    }),
                eventFilters: conditions.filters,
                watch,
                inChat: routineDraft.inChat,
                sendToMessagingApp: routineDraft.sendToMessagingApp,
                endsAt: routineDraftEndsAt(routineDraft.endsOn, repeats, createTimezone),
                ...routineModel,
              });
            }
            if (routineSaveRequest.current === saveRequest && activeBotId.current === targetBotId) {
              setEditingRoutine(saved);
              // Fields edited while the save was in flight keep the newer value.
              const fresh = draftStateFromRoutine(saved);
              setRoutineDraft(
                (current) =>
                  Object.fromEntries(
                    Object.entries(fresh).map(([key, value]) => {
                      const field = key as keyof RoutineDraftState;
                      return [key, current[field] === routineDraft[field] ? value : current[field]];
                    }),
                  ) as RoutineDraftState,
              );
            }
          } catch (error) {
            if (routineSaveRequest.current !== saveRequest || activeBotId.current !== targetBotId) {
              return;
            }
            setRoutineError(errorText(error, t`Could not save routine`));
            return;
          } finally {
            routineSavePending.current = false;
            setSavingRoutine(false);
          }
          if (routineSaveRequest.current !== saveRequest || activeBotId.current !== targetBotId) {
            return;
          }
          await refreshThread(targetBotId).catch(() => undefined);
        },
        onSetActive: async (on) => {
          const targetBotId = active.id;
          const targetRoutine = editingRoutine;
          if (!targetRoutine || targetRoutine.botId !== targetBotId) return;
          if (routineSavePending.current) return;
          const saveRequest = ++routineSaveRequest.current;
          routineSavePending.current = true;
          setSavingRoutine(true);
          setRoutineError(null);
          setRoutineDraft((current) => ({ ...current, active: on }));
          try {
            const saved = await rpc.routines.update({ routineId: targetRoutine.id, active: on });
            if (routineSaveRequest.current === saveRequest && activeBotId.current === targetBotId) {
              setEditingRoutine(saved);
              setRoutineDraft((current) => ({ ...current, active: saved.active }));
            }
          } catch (error) {
            if (routineSaveRequest.current !== saveRequest || activeBotId.current !== targetBotId) {
              return;
            }
            setRoutineDraft((current) => ({ ...current, active: targetRoutine.active }));
            setRoutineError(errorText(error, t`Could not save routine`));
            return;
          } finally {
            routineSavePending.current = false;
            setSavingRoutine(false);
          }
          if (activeBotId.current === targetBotId) {
            await refreshThread(targetBotId).catch(() => undefined);
          }
        },
        onCopy: () => {
          if (!editingRoutine) return;
          const name = editingRoutine.name;
          const copy = routineCopy(editingRoutine, t`${name} (copy)`);
          if (!copy) return;
          setRoutineDraft(draftStateFromRoutine(copy));
          setEditingRoutine(null);
          setRoutineError(null);
        },
        onTestRun: () => {
          if (!editingRoutine) return;
          setRoutineError(null);
          return runRoutine(editingRoutine, (message) => {
            if (activeBotId.current === editingRoutine.botId) setRoutineError(message);
          });
        },
        onDelete: () => {
          if (editingRoutine) {
            setDeleteRoutineTarget(editingRoutine);
            return;
          }
          setPanel("settings");
        },
        onConnectApps,
      } satisfies ComponentProps<typeof RoutineEditor>)
    : null;
  const deleteDialogProps = deleteRoutineTarget
    ? {
        item: deleteRoutineTarget,
        noun: "routine" as const,
        onCancel: () => setDeleteRoutineTarget(null),
        onConfirm: async () => {
          const target = deleteRoutineTarget;
          await rpc.routines.remove({ routineId: target.id });
          setDeleteRoutineTarget(null);
          setEditingRoutine((current) => (current?.id === target.id ? null : current));
          if (activeBotId.current !== target.botId) return;
          await refreshThread(target.botId);
          if (activeBotId.current === target.botId) setPanel("settings");
        },
      }
    : null;
  return {
    editorProps,
    deleteDialogProps,
    editingRoutine,
    restoreRoutine,
    editRoutine: restoreRoutine,
    startRoutine,
    runFromList: runningRoutine
      ? undefined
      : (routine: Routine) => runRoutine(routine, toast.error),
    resetRoutineTarget,
    leaveRoutine,
    addSkillRoutine,
  };
}
