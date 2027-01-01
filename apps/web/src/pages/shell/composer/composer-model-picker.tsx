import { useLingui } from "@lingui/react/macro";
import type { Bot, ThinkingLevel } from "@rakazo/contracts";
import {
  botModelKey,
  botModelPick,
  botModelState,
  fallbackModelOffer,
  hasWarmPromptCache,
} from "@rakazo/core";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { thinkingLevelLabel } from "@rakazo/i18n/thinking-level";
import {
  Button,
  Command,
  CommandGroup,
  CommandItem,
  CommandList,
  Kbd,
  toast,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useEffect, useRef } from "react";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { errorText } from "../../../lib/query/user-error";
import { useMemberLimits } from "../../../lib/spaces/space-policy";
import { ChatModelPicker } from "../chat/chat-model-picker";
import { chordKeys, chordLabel, isApplePlatform } from "../shell-shortcuts";

/** What the shell's keys can do with the picker while it is shown. */
export type ComposerModelKeys = {
  stepThinking: () => boolean;
  /** Whether the list may open now; closing it always may. */
  canOpen: () => boolean;
};

/**
 * The chat's model beside Send, for people who turned it on. Its panel lists the models with the
 * thinking levels beside them; each pick saves to the bot.
 */
export function ComposerModelPicker({
  bot,
  disabled,
  lastReplyAt,
  onSaved,
  onConnect,
  onConnectProvider,
  open,
  onOpenChange,
  onKeysChange,
}: {
  bot: Bot;
  disabled?: boolean;
  /** Latest assistant reply timestamp in the active thread, used to note warm prompt caches. */
  lastReplyAt?: string | null;
  onSaved: (bot: Bot) => void;
  /** Opens the model connections, offered when no provider is connected yet. */
  onConnect: () => void;
  /** Opens setup directly for a local CLI provider offered by the server. */
  onConnectProvider?: (provider: string) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /**
   * Receives what the keyboard can do once the button is shown and usable, and null when it stops
   * being either, so the keys act only on a picker that is really there.
   */
  onKeysChange?: (keys: ComposerModelKeys | null) => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const credentials = useQuery(queries.models.credentials.queryOptions()).data;
  const catalog = useQuery(queries.models.list.queryOptions()).data;
  const me = useQuery(queries.me.queryOptions()).data;
  // A model the Space locks is not the chat's to change.
  const locked = Boolean(useMemberLimits().model);
  const onFailed = (error: Error) => toast.error(errorText(error, t`Could not change the model`));
  const pendingUndo = useRef<{ key: string; thinkingLevel: ThinkingLevel | null } | null>(null);
  const restoreModel = useSave({
    save: (prev: { key: string; thinkingLevel: ThinkingLevel | null }, client) =>
      client.bots.update({
        botId: bot.id,
        ...botModelPick(prev.key),
        thinkingLevel: prev.thinkingLevel,
      }),
    stale: [queries.bots.list.key()],
    onSaved: (updated) => onSaved(updated),
    onFailed,
  });
  const saveModel = useSave({
    save: (key: string, client) => client.bots.update({ botId: bot.id, ...botModelPick(key) }),
    stale: [queries.bots.list.key()],
    onSaved: (updated) => {
      onSaved(updated);
      const restore = pendingUndo.current;
      pendingUndo.current = null;
      if (restore) {
        toast(t`Prompt cache reset`, {
          description: t`Switching models means the next reply may take longer and use more tokens.`,
          action: {
            label: t`Undo`,
            onClick: () => restoreModel.run(restore),
          },
        });
      }
    },
    onFailed: (error) => {
      pendingUndo.current = null;
      onFailed(error);
    },
  });
  const saveThinking = useSave({
    save: (level: ThinkingLevel | null, client) =>
      client.bots.update({ botId: bot.id, thinkingLevel: level }),
    stale: [queries.bots.list.key()],
    onSaved,
    onFailed,
  });

  // The shell's key press calls the latest step, which reads this render's levels.
  const thinkingStep = useRef<(() => boolean) | null>(null);
  const saving = useRef(false);
  const ready = Boolean(credentials && catalog && me) && !disabled && !locked;
  useEffect(() => {
    if (!ready) return;
    onKeysChange?.({
      stepThinking: () => thinkingStep.current?.() ?? false,
      canOpen: () => !saving.current,
    });
    return () => onKeysChange?.(null);
  }, [onKeysChange, ready]);

  if (!credentials || !catalog || !me || locked) {
    thinkingStep.current = null;
    return null;
  }
  const savedKey = botModelKey(bot);
  const pendingModel = saveModel.pending
    ? saveModel.input
    : restoreModel.pending
      ? restoreModel.input?.key
      : undefined;
  const modelPending = pendingModel !== undefined;
  const {
    shownKey,
    selectedProvider,
    selectedName,
    selectedMark,
    choices,
    connectableCliProviders,
    thinkingLevels,
    defaultThinkingLevel,
    pickedModelKey,
    savedThinkingLevel,
    nothingConnected,
  } = botModelState({
    credentials,
    catalog: catalog.map(localizeModelEntry),
    me,
    modelKey: pendingModel ?? savedKey,
  });
  // A new model starts on its default level, so the saved one shows only while the model stays.
  const thinking: ThinkingLevel | null = modelPending
    ? null
    : saveThinking.pending
      ? (saveThinking.input ?? null)
      : bot.thinkingLevel;
  // The level in use: the saved one, or the model's default while none is saved.
  const level = thinking ?? defaultThinkingLevel;
  const shownThinking = thinkingLevels.length ? thinkingLevelLabel(level) : undefined;
  const busy = disabled || saveModel.pending || restoreModel.pending || saveThinking.pending;
  // A pick made mid-save would be dropped, so the key opens the list only when a click could.
  saving.current = busy;
  // Steps from the level in use (the default's when none is saved) to the next, wrapping. Landing
  // on the default's level saves Default, so the bot keeps following later default changes.
  thinkingStep.current =
    thinkingLevels.length && !busy
      ? () => {
          const current = thinkingLevels.findIndex((option) => option === level);
          const next = thinkingLevels[(current + 1) % thinkingLevels.length];
          if (next === undefined) return false;
          const value = savedThinkingLevel(next);
          // A model with one level has nowhere to step.
          if (value === thinking) return false;
          saveThinking.run(value);
          return true;
        }
      : null;
  const apple = isApplePlatform();
  const modelKeys = chordKeys({ apple }, "M", true);
  const thinkingKeys = chordKeys({ apple }, "E", true);
  const cacheWarm = hasWarmPromptCache(lastReplyAt, selectedProvider);
  return (
    <ChatModelPicker
      compact
      choices={choices}
      value={shownKey}
      // The button names the model alone; the list keeps each row's full name.
      selectedLabel={selectedName}
      mark={selectedMark}
      detail={shownThinking}
      disabled={busy}
      open={open}
      onOpenChange={onOpenChange}
      keyShortcuts={apple ? "Meta+Shift+M" : "Control+Shift+M"}
      hint={
        <>
          {t`Model`}
          <Kbd>{chordLabel({ apple }, modelKeys)}</Kbd>
          {thinkingLevels.length > 1 ? (
            <>
              <span className="ms-1">{t`Thinking`}</span>
              <Kbd>{chordLabel({ apple }, thinkingKeys)}</Kbd>
            </>
          ) : null}
        </>
      }
      onChange={(key) => {
        const saved = pickedModelKey(key);
        if (saved !== undefined) {
          pendingUndo.current = cacheWarm
            ? { key: savedKey, thinkingLevel: bot.thinkingLevel }
            : null;
          saveModel.run(saved);
        }
      }}
      // A model with thinking levels keeps the panel open, so its level can be set next.
      onConnect={onConnect}
      connectLabel={nothingConnected ? undefined : t`Add provider`}
      connectProviders={connectableCliProviders}
      onConnectProvider={onConnectProvider}
      staysOpen={(key) =>
        botModelState({
          credentials,
          catalog: catalog.map(localizeModelEntry),
          me,
          modelKey: key,
        }).thinkingLevels.length > 0
      }
      aside={
        thinkingLevels.length
          ? (close) => (
              <Command className="h-auto rounded-none bg-popover">
                <CommandList className="max-h-none">
                  <CommandGroup heading={t`Thinking`}>
                    {thinkingLevels.map((option) => (
                      <CommandItem
                        key={option}
                        value={option}
                        data-checked={option === level}
                        // A model save resets thinking, so a level picked meanwhile would be lost.
                        disabled={saveModel.pending}
                        onSelect={() => {
                          const saved = savedThinkingLevel(option);
                          if (saved !== thinking) saveThinking.run(saved);
                          close();
                        }}
                      >
                        {thinkingLevelLabel(option)}
                      </CommandItem>
                    ))}
                  </CommandGroup>
                </CommandList>
              </Command>
            )
          : undefined
      }
    />
  );
}

export type ModelFallbackTarget = {
  bot: Bot;
  onBotSaved: (bot: Bot) => void;
  onRetryRun: () => void;
};

/**
 * Offered when a user chat run fails with the composer model picker on.
 * Switches the bot to the first usable configured backup model and retries in one click,
 * or renders `fallback` (such as "Try again") when no usable backup is configured.
 */
export function ModelFallbackButton({
  bot,
  onBotSaved,
  onRetryRun,
  fallback = null,
}: ModelFallbackTarget & { fallback?: ReactNode }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const backups = useQuery(queries.models.backups.queryOptions()).data;
  const credentials = useQuery(queries.models.credentials.queryOptions()).data;
  const catalog = useQuery(queries.models.list.queryOptions()).data;
  const me = useQuery(queries.me.queryOptions()).data;
  const switchAndRetry = useSave({
    save: (key: string, client) => client.bots.update({ botId: bot.id, ...botModelPick(key) }),
    stale: [queries.bots.list.key()],
    onSaved: (updated) => {
      onBotSaved(updated);
      onRetryRun();
    },
    onFailed: (error: Error) => toast.error(errorText(error, t`Could not switch model`)),
  });

  const offer =
    backups && credentials && catalog && me
      ? fallbackModelOffer({
          backups: bot.fallbackModel ? [bot.fallbackModel] : backups,
          credentials,
          catalog: catalog.map(localizeModelEntry),
          me,
          modelKey: botModelKey(bot),
        })
      : null;

  if (!offer) return fallback;
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={switchAndRetry.pending}
      data-testid="composer-error-use-fallback"
      onClick={() => switchAndRetry.run(offer.key)}
      className="shrink-0"
    >
      {t`Use ${offer.label}`}
    </Button>
  );
}
