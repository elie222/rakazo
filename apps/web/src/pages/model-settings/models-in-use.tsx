import { Trans, useLingui } from "@lingui/react/macro";
import type { ListedBot, Routine, SettingsScope, ThinkingLevel } from "@rakazo/contracts";
import {
  backupChoiceKey,
  connectedModelLabel,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  ROUTINE_MENTION_BATCH_MAX,
} from "@rakazo/contracts";
import {
  botModelSelection,
  catalogEntryFor,
  connectedModelChoices,
  connectionForModelChoice,
  modelPickerThinkingLevels,
} from "@rakazo/core";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { thinkingLevelLabel } from "@rakazo/i18n/thinking-level";
import {
  Button,
  Disclosure,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  Spinner,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { MoreHorizontal } from "lucide-react";
import { useState } from "react";
import { Notice } from "../../components/Notice";
import { SettingsGroup } from "../../components/settings/SettingsRows";
import { spaceQueries, useSave, useSpaceQueries } from "../../lib/query/query";
import { SpaceRpcProvider, useSpaceRpc } from "../../lib/query/space-rpc";
import { errorText } from "../../lib/query/user-error";
import type { RoleModelOption } from "./role-model-picker";
import { RoleModelPicker, rolePickerTrigger } from "./role-model-picker";

type Model = { provider: string; modelId: string; credentialId?: string };

type Props = {
  userId: string;
  /** The Space these settings are bound to; with the Space's own models only its bots show. */
  spaceId: string;
  scope: SettingsScope;
  providerLabel: (provider: string) => string;
};

/**
 * Show saved model choices, since execution can fall back to another model. A model can be
 * swapped everywhere from one place. It reads nothing until opened.
 */
export function ModelsInUse(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <Disclosure
      data-testid="models-in-use"
      className="mb-8"
      open={open}
      onOpenChange={setOpen}
      summary={
        <span className="text-body text-muted-foreground">
          <Trans>Bot models</Trans>
        </span>
      }
      contentClassName="pt-3"
    >
      {open ? <ModelsInUseList {...props} /> : null}
    </Disclosure>
  );
}

function ModelsInUseList({ userId, spaceId, scope, ...rest }: Props) {
  const { t } = useLingui();
  const spacesQuery = useQuery({
    ...spaceQueries(userId, spaceId).spaces.list.queryOptions({ input: {} }),
    enabled: scope === "account",
    refetchOnMount: "always",
  });
  const spaces =
    scope === "account"
      ? (spacesQuery.data?.spaces.map((space) => ({ id: space.id, name: space.name })) ?? null)
      : [{ id: spaceId, name: "" }];
  return (
    <div>
      {spacesQuery.error ? (
        <Notice tone="error">{errorText(spacesQuery.error, t`Could not load Spaces`)}</Notice>
      ) : !spaces ? (
        <Spinner className="mx-auto size-5 text-muted-foreground" aria-label={t`Loading…`} />
      ) : (
        spaces.map((space) => (
          <SpaceRpcProvider key={space.id} spaceId={space.id}>
            <SpaceModels
              {...rest}
              userId={userId}
              spaceId={space.id}
              spaceName={spaces.length > 1 ? space.name : undefined}
            />
          </SpaceRpcProvider>
        ))
      )}
    </div>
  );
}

/** Shared bots are open to every member; a private one to its creator or a Space owner. */
const canChangeBot = (bot: ListedBot) =>
  !bot.archivedAt && (bot.conversationMode !== "private" || Boolean(bot.canChangeConversationMode));

const ownModel = (item: {
  modelProvider: string | null;
  modelId: string | null;
  modelCredentialId?: string | null;
}): Model | null =>
  item.modelProvider && item.modelId
    ? {
        provider: item.modelProvider,
        modelId: item.modelId,
        ...(item.modelCredentialId ? { credentialId: item.modelCredentialId } : {}),
      }
    : null;

function SpaceModels({
  userId,
  spaceId,
  spaceName,
  providerLabel,
}: Omit<Props, "scope"> & { spaceName?: string }) {
  const rpc = useSpaceRpc();
  const { t } = useLingui();
  const queries = spaceQueries(userId, spaceId);
  const fresh = { refetchOnMount: "always" } as const;
  const botsQuery = useQuery({ ...queries.bots.list.queryOptions(), ...fresh });
  const role = useQuery({
    ...queries.models.role.queryOptions({ input: { role: "main", expectedUserId: userId } }),
    ...fresh,
  });
  const meQuery = useQuery({ ...queries.me.queryOptions(), ...fresh });
  // A Space can use its own connections, so each Space offers the models its bots can run on.
  const credentialsQuery = useQuery({ ...queries.models.credentials.queryOptions(), ...fresh });
  const catalogQuery = useQuery({ ...queries.models.list.queryOptions(), ...fresh });
  const policy = useQuery({ ...queries.spacePolicy.get.queryOptions(), ...fresh });
  const locked = policy.data?.model;
  const bots = (botsQuery.data ?? []).filter(canChangeBot);
  const botIds = bots.map((bot) => bot.id);
  const routinesQuery = useQuery({
    ...queries.routines.listForMentions.queryOptions({ input: { botIds } }),
    ...fresh,
    enabled: botIds.length > 0,
    // The batch read takes a bounded number of bots, so a large Space reads in parts.
    queryFn: async () => {
      const parts: string[][] = [];
      for (let at = 0; at < botIds.length; at += ROUTINE_MENTION_BATCH_MAX)
        parts.push(botIds.slice(at, at + ROUTINE_MENTION_BATCH_MAX));
      return (
        await Promise.all(parts.map((ids) => rpc.routines.listForMentions({ botIds: ids })))
      ).flat();
    },
  });
  const routinesByBot = new Map(
    (routinesQuery.data ?? []).map((entry) => [
      entry.botId,
      // Another member's routine is only theirs to change.
      entry.routines.filter((routine) => routine.editable !== false),
    ]),
  );
  const credentials = credentialsQuery.data ?? [];
  const catalog = (catalogQuery.data ?? []).map(localizeModelEntry);
  // A shared bot can be pinned to another member's connection. Show the viewer's route.
  const servingConnection = (model: Model) =>
    connectionForModelChoice(credentials, model) ??
    connectionForModelChoice(credentials, { provider: model.provider, modelId: model.modelId });
  const label = (model: Model, sharedDefault = false) => {
    const entry = catalogEntryFor(catalog, model.provider, model.modelId);
    return model.provider === OPENAI_COMPATIBLE_PROVIDER_ID
      ? connectedModelLabel(
          sharedDefault ? undefined : servingConnection(model),
          model.modelId,
          entry,
        )
      : (entry?.label ?? t`Saved model`);
  };
  // Bots can run on one connection of a provider that has several; routines run on the provider's.
  const botChoices = connectedModelChoices(credentials, catalog, { byConnection: true });
  const optionsFor = (choices: typeof botChoices): RoleModelOption[] =>
    choices.map((choice) => ({
      ...(catalogEntryFor(catalog, choice.provider, choice.modelId) ?? { billing: "" }),
      provider: choice.provider,
      id: choice.modelId,
      label: choice.modelLabel ?? choice.label,
      providerName: choice.providerLabel ?? providerLabel(choice.provider),
      ...(choice.credentialId ? { credentialId: choice.credentialId } : {}),
    }));
  const botOptions = optionsFor(botChoices);
  const routineChoices = connectedModelChoices(credentials, catalog, { connectedOnly: true });
  const routineKeys = new Set(routineChoices.map(backupChoiceKey));
  const routineOptions = optionsFor(routineChoices);
  function withSavedPin(
    options: RoleModelOption[],
    current: Model,
    name: string,
  ): RoleModelOption[] {
    return [
      {
        provider: current.provider,
        id: current.modelId,
        credentialId: current.credentialId,
        label: t`Saved model`,
        providerName: name,
        billing: "",
      },
      ...options,
    ];
  }
  const levelsFor = (model: Model, inherited = false) =>
    modelPickerThinkingLevels(
      inherited
        ? credentials.find((credential) => credential.id === model.credentialId)
        : servingConnection(model),
      catalogEntryFor(catalog, model.provider, model.modelId),
      model.modelId,
    );

  const me = meQuery.data;
  // Without a usable main model the defaults are only built-in names, so nothing inherits them.
  const mainModel: Model | null =
    me && !me.needsModel && me.defaultProvider && me.defaultModel
      ? {
          provider: me.defaultProvider,
          modelId: me.defaultModel,
          ...(me.defaultCredentialId ? { credentialId: me.defaultCredentialId } : {}),
        }
      : null;
  const lockedLabel = locked
    ? (catalogEntryFor(catalog, locked.provider, locked.modelId)?.label ?? t`Saved model`)
    : null;

  const primary = role.data?.primary;
  const mainThinking =
    primary && mainModel && backupChoiceKey(primary) === backupChoiceKey(mainModel)
      ? primary.thinkingLevel
      : null;
  function displayedThinking(own: Model | null, level: ThinkingLevel | null) {
    const selected = locked ?? own ?? mainModel;
    if (!selected) return null;
    if (level && (!own || backupChoiceKey(own) === backupChoiceKey(selected))) return level;
    return mainModel && backupChoiceKey(mainModel) === backupChoiceKey(selected)
      ? (mainThinking ?? null)
      : null;
  }

  const error =
    role.error ??
    policy.error ??
    botsQuery.error ??
    meQuery.error ??
    credentialsQuery.error ??
    catalogQuery.error ??
    routinesQuery.error;
  if (error)
    return (
      <Notice tone="error" className="mb-4">
        {errorText(error, t`Could not load bots`)}
      </Notice>
    );
  if (
    role.isPending ||
    policy.isPending ||
    !botsQuery.data ||
    !me ||
    !credentialsQuery.data ||
    !catalogQuery.data
  )
    return null;
  if (!bots.length) return null;

  return (
    <div className="mb-6" data-testid={`models-in-use-space-${spaceId}`}>
      {spaceName ? (
        <p className="mb-2 text-label text-muted-foreground" data-testid="models-in-use-space-name">
          {spaceName}
        </p>
      ) : null}
      <div className="space-y-3">
        {bots.map((bot) => {
          const own = ownModel(bot);
          const botModel = own ?? mainModel;
          const botThinking = displayedThinking(own, bot.thinkingLevel);
          // Keep missing pins selected so Enter cannot silently switch to the main model.
          const current = botModelSelection(botChoices, credentials, own);
          const savedPin =
            current?.provider === OPENAI_COMPATIBLE_PROVIDER_ID &&
            !botChoices.some(
              (choice) =>
                choice.credentialId === current.credentialId && choice.modelId === current.modelId,
            );
          const botModelLabel = botModel
            ? label(botModel, !own && me.defaultCredentialId === null)
            : t`No model`;
          return (
            <SettingsGroup key={bot.id} as="ul" data-testid={`models-in-use-bot-${bot.id}`}>
              <UsageRow
                name={bot.name}
                lockedLabel={lockedLabel}
                modelLabel={botModelLabel}
                source={own ? undefined : t`Follows main model`}
                followLabel={t`Follow main model`}
                options={savedPin ? withSavedPin(botOptions, current, botModelLabel) : botOptions}
                current={current}
                thinking={bot.thinkingLevel}
                displayedThinking={botThinking}
                levels={
                  botModel && !locked
                    ? levelsFor(botModel, !own).filter((level) => level !== "off")
                    : []
                }
                target={{ botId: bot.id }}
              />
              {(routinesByBot.get(bot.id) ?? []).map((routine: Routine) => {
                const routineOwn = ownModel(routine);
                const routineLabel = routineOwn ? label(routineOwn) : botModelLabel;
                return (
                  <UsageRow
                    key={routine.id}
                    name={routine.name}
                    lockedLabel={lockedLabel}
                    modelLabel={routineLabel}
                    source={routineOwn ? undefined : t`Follows bot`}
                    followLabel={t`Follow bot`}
                    options={
                      routineOwn && !routineKeys.has(backupChoiceKey(routineOwn))
                        ? withSavedPin(routineOptions, routineOwn, routineLabel)
                        : routineOptions
                    }
                    current={routineOwn}
                    thinking={routine.thinkingLevel}
                    displayedThinking={
                      routineOwn
                        ? displayedThinking(routineOwn, routine.thinkingLevel)
                        : botThinking
                    }
                    levels={routineOwn && !locked ? levelsFor(routineOwn) : []}
                    target={{ routineId: routine.id }}
                  />
                );
              })}
            </SettingsGroup>
          );
        })}
      </div>
    </div>
  );
}

function UsageRow({
  name,
  target,
  lockedLabel,
  modelLabel,
  source,
  followLabel,
  options,
  current,
  thinking,
  displayedThinking,
  levels,
}: {
  name: string;
  target: { botId: string } | { routineId: string };
  /** The Space runs every bot on this model. */
  lockedLabel: string | null;
  modelLabel: string;
  /** Where an inherited model comes from; unset when the row has its own. */
  source?: string;
  followLabel: string;
  options: RoleModelOption[];
  current: Model | null;
  thinking: ThinkingLevel | null;
  displayedThinking: ThinkingLevel | null;
  levels: ThinkingLevel[];
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const nested = "routineId" in target;
  const save = useSave({
    failed: t`Could not change the model. Try again.`,
    stale: [nested ? queries.routines.key() : queries.bots.list.key()],
    save: async (
      change: { option: RoleModelOption | null } | { thinkingLevel: ThinkingLevel | null },
      client,
    ) => {
      if ("option" in change) {
        const { option } = change;
        const patch = {
          modelProvider: option?.provider ?? null,
          modelId: option?.id ?? null,
          thinkingLevel: null,
        };
        if (nested) await client.routines.update({ ...target, ...patch });
        else
          await client.bots.update({
            ...target,
            ...patch,
            modelCredentialId: option?.credentialId ?? null,
          });
      } else if (nested) {
        await client.routines.update({ ...target, ...change });
      } else {
        await client.bots.update({ ...target, ...change });
      }
    },
  });
  return (
    <li
      className={`flex min-h-[52px] items-center gap-2.5 py-2 pe-2 ${nested ? "ps-8" : "ps-3"}`}
      data-testid="models-in-use-row"
    >
      <span
        className={`w-32 shrink-0 truncate ${nested ? "text-body-sm text-muted-foreground" : "text-body"}`}
      >
        {name}
      </span>
      {lockedLabel ? (
        <span className="flex min-w-0 flex-1 items-baseline gap-2 py-1">
          <span className="truncate text-body-lg text-foreground">{lockedLabel}</span>
          <span className="truncate text-body-sm text-muted-foreground">
            <Trans>Set by this Space</Trans>
          </span>
        </span>
      ) : (
        <RoleModelPicker
          trigger={rolePickerTrigger(modelLabel, source)}
          label={t`Change model for ${name}`}
          options={options}
          current={current ?? undefined}
          defaultOption={current ? { label: followLabel } : undefined}
          providers={[]}
          disabled={save.pending}
          onPick={(option) => save.run({ option })}
          onConnect={() => undefined}
        />
      )}
      {displayedThinking ? (
        <span className="shrink-0 rounded-full bg-accent px-2 py-0.5 text-body-sm text-muted-foreground">
          <Trans>Thinking: {thinkingLevelLabel(displayedThinking)}</Trans>
        </span>
      ) : null}
      {levels.length ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon"
                className="shrink-0 text-muted-foreground"
                aria-label={t`${name} options`}
                disabled={save.pending}
              />
            }
          >
            <MoreHorizontal />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-[200px]">
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <Trans>Thinking</Trans>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup
                  value={thinking ?? ""}
                  onValueChange={(value) =>
                    save.run({
                      thinkingLevel: (value || null) as ThinkingLevel | null,
                    })
                  }
                >
                  <DropdownMenuRadioItem value="">
                    <Trans>Default</Trans>
                  </DropdownMenuRadioItem>
                  {levels.map((level) => (
                    <DropdownMenuRadioItem key={level} value={level}>
                      {thinkingLevelLabel(level)}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </li>
  );
}
