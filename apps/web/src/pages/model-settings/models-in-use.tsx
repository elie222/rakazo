import { Trans, useLingui } from "@lingui/react/macro";
import type {
  ListedBot,
  Routine,
  SettingsScope,
  ThinkingLevel,
  UpdateBotInput,
} from "@rakazo/contracts";
import { ROUTINE_MENTION_BATCH_MAX } from "@rakazo/contracts";
import {
  catalogEntryFor,
  connectedModelChoices,
  credentialForModel,
  modelThinkingLevels,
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
import { MoreHorizontal, RefreshCw } from "lucide-react";
import { useState } from "react";
import { Notice } from "../../components/Notice";
import { SettingsGroup } from "../../components/settings/SettingsRows";
import { spaceQueries, useSave } from "../../lib/query/query";
import type { RpcClient } from "../../lib/query/rpc";
import { SpaceRpcProvider, useSpaceRpc } from "../../lib/query/space-rpc";
import { errorText } from "../../lib/query/user-error";
import { useMemberLimits } from "../../lib/spaces/space-policy";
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
 * Every bot and routine the member can change, with the model each runs, so a model can be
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
          <Trans>Models in use</Trans>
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
  const [scan, setScan] = useState(0);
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
      <div className="mb-3 flex justify-end">
        <Button
          variant="ghost"
          size="xs"
          className="text-muted-foreground"
          onClick={() => {
            setScan((value) => value + 1);
            if (scope === "account") void spacesQuery.refetch();
          }}
        >
          <RefreshCw aria-hidden />
          <Trans>Refresh</Trans>
        </Button>
      </div>
      {spacesQuery.error ? (
        <Notice tone="error">{errorText(spacesQuery.error, t`Could not load Spaces`)}</Notice>
      ) : !spaces ? (
        <Spinner className="mx-auto size-5 text-muted-foreground" aria-label={t`Loading…`} />
      ) : (
        spaces.map((space) => (
          <SpaceRpcProvider key={`${space.id}:${scan}`} spaceId={space.id}>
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

type Save =
  | { kind: "bot"; id: string; patch: UpdateBotInput }
  | { kind: "routine"; id: string; patch: Parameters<RpcClient["routines"]["update"]>[0] };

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
  const meQuery = useQuery({ ...queries.me.queryOptions(), ...fresh });
  // A Space can use its own connections, so each Space offers the models its bots can run on.
  const credentialsQuery = useQuery({ ...queries.models.credentials.queryOptions(), ...fresh });
  const catalogQuery = useQuery({ ...queries.models.list.queryOptions(), ...fresh });
  const locked = useMemberLimits(spaceId).model;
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
  const save = useSave({
    failed: t`Could not change the model. Try again.`,
    stale: [queries.bots.list.key(), queries.routines.key()],
    save: async (input: Save, client): Promise<void> => {
      if (input.kind === "bot") await client.bots.update(input.patch);
      else await client.routines.update(input.patch);
    },
  });

  const credentials = credentialsQuery.data ?? [];
  const catalog = (catalogQuery.data ?? []).map(localizeModelEntry);
  const label = (model: Model) =>
    catalogEntryFor(catalog, model.provider, model.modelId)?.label ?? model.modelId;
  // Bots can run on one connection of a provider that has several; routines run on the provider's.
  const optionsFor = (byConnection: boolean): RoleModelOption[] =>
    connectedModelChoices(credentials, catalog, { byConnection }).map((choice) => ({
      ...(catalogEntryFor(catalog, choice.provider, choice.modelId) ?? { billing: "" }),
      provider: choice.provider,
      id: choice.modelId,
      label: choice.modelLabel ?? choice.label,
      providerName: choice.providerLabel ?? providerLabel(choice.provider),
      ...(choice.credentialId ? { credentialId: choice.credentialId } : {}),
    }));
  const botOptions = optionsFor(true);
  const routineOptions = optionsFor(false);
  const levelsFor = (model: Model) =>
    modelThinkingLevels(
      model.credentialId
        ? credentials.find((credential) => credential.id === model.credentialId)
        : credentialForModel(credentials, model.provider, model.modelId),
      catalogEntryFor(catalog, model.provider, model.modelId),
      model.modelId,
    ).filter((level) => level !== "off");

  const me = meQuery.data;
  const mainModel: Model | null =
    me?.defaultProvider && me.defaultModel
      ? {
          provider: me.defaultProvider,
          modelId: me.defaultModel,
          ...(me.defaultCredentialId ? { credentialId: me.defaultCredentialId } : {}),
        }
      : null;
  const lockedLabel = locked ? label({ provider: locked.provider, modelId: locked.modelId }) : null;

  const error =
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
  if (!botsQuery.data || !me || !credentialsQuery.data || !catalogQuery.data) return null;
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
          const botModelLabel = botModel ? label(botModel) : t`No model`;
          return (
            <SettingsGroup key={bot.id} as="ul" data-testid={`models-in-use-bot-${bot.id}`}>
              <UsageRow
                name={bot.name}
                lockedLabel={lockedLabel}
                modelLabel={botModelLabel}
                source={own ? undefined : t`Follows main model`}
                followLabel={t`Follow main model`}
                options={botOptions}
                current={own}
                // A bot's level applies to the model it runs, its own or the main one.
                thinking={botModel && !locked ? bot.thinkingLevel : null}
                levels={botModel && !locked ? levelsFor(botModel) : []}
                pending={save.pending && save.input?.id === bot.id}
                onPick={(option) =>
                  save.run({
                    kind: "bot",
                    id: bot.id,
                    patch: {
                      botId: bot.id,
                      modelProvider: option?.provider ?? null,
                      modelId: option?.id ?? null,
                      modelCredentialId: option?.credentialId ?? null,
                      thinkingLevel: null,
                    },
                  })
                }
                onThinking={(thinkingLevel) =>
                  save.run({ kind: "bot", id: bot.id, patch: { botId: bot.id, thinkingLevel } })
                }
              />
              {(routinesByBot.get(bot.id) ?? []).map((routine: Routine) => {
                const routineOwn = ownModel(routine);
                return (
                  <UsageRow
                    key={routine.id}
                    nested
                    name={routine.name}
                    lockedLabel={lockedLabel}
                    modelLabel={routineOwn ? label(routineOwn) : botModelLabel}
                    source={routineOwn ? undefined : t`Follows bot`}
                    followLabel={t`Follow bot`}
                    options={routineOptions}
                    current={routineOwn}
                    thinking={routineOwn && !locked ? routine.thinkingLevel : null}
                    levels={routineOwn && !locked ? levelsFor(routineOwn) : []}
                    pending={save.pending && save.input?.id === routine.id}
                    onPick={(option) =>
                      save.run({
                        kind: "routine",
                        id: routine.id,
                        patch: {
                          routineId: routine.id,
                          modelProvider: option?.provider ?? null,
                          modelId: option?.id ?? null,
                          thinkingLevel: null,
                        },
                      })
                    }
                    onThinking={(thinkingLevel) =>
                      routineOwn &&
                      save.run({
                        kind: "routine",
                        id: routine.id,
                        // A routine's level belongs to its own model, so the model goes with it.
                        patch: {
                          routineId: routine.id,
                          modelProvider: routineOwn.provider,
                          modelId: routineOwn.modelId,
                          thinkingLevel,
                        },
                      })
                    }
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
  nested,
  lockedLabel,
  modelLabel,
  source,
  followLabel,
  options,
  current,
  thinking,
  levels,
  pending,
  onPick,
  onThinking,
}: {
  name: string;
  nested?: boolean;
  /** The Space runs every bot on this model. */
  lockedLabel: string | null;
  modelLabel: string;
  /** Where an inherited model comes from; unset when the row has its own. */
  source?: string;
  followLabel: string;
  options: RoleModelOption[];
  current: Model | null;
  thinking: ThinkingLevel | null;
  levels: ThinkingLevel[];
  pending: boolean;
  onPick: (option: RoleModelOption | null) => void;
  onThinking: (level: ThinkingLevel | null) => void;
}) {
  const { t } = useLingui();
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
          disabled={pending}
          onPick={onPick}
          onConnect={() => undefined}
        />
      )}
      {levels.length && thinking ? (
        <span className="shrink-0 rounded-full bg-accent px-2 py-0.5 text-body-sm text-muted-foreground">
          <Trans>Thinking: {thinkingLevelLabel(thinking)}</Trans>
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
                disabled={pending}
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
                  onValueChange={(value) => onThinking((value || null) as ThinkingLevel | null)}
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
