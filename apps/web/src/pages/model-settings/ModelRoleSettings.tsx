import { Trans, useLingui } from "@lingui/react/macro";
import type {
  ModelBackupChoice,
  ModelCredential,
  ModelRole,
  ModelRoleChoice,
  ModelRoleSettings as ModelRoleSettingsValue,
  SettingsScope,
  ThinkingLevel,
} from "@rakazo/contracts";
import {
  canMoveModelRoleRow,
  connectedBackupOptions,
  filterRoleConnectProviders,
  MAX_MODEL_BACKUPS,
  modelConnectionNames,
  modelRoleChoiceKey,
  modelSupportsRole,
} from "@rakazo/contracts";
import {
  catalogEntryFor,
  connectionForModelChoice,
  createModelRoleSettings,
  modelDefaultThinkingLevel,
  modelMark,
  modelRoleListPatch,
  modelRoleThinkingPatch,
  modelSettingsEditable,
  modelThinkingLevels,
  organizationChoiceId,
  organizationChoiceKey,
  organizationModelRoleState,
  sameModelRoleChoice,
} from "@rakazo/core";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { thinkingLevelLabel } from "@rakazo/i18n/thinking-level";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { GripVertical, MoreHorizontal, Plus } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ModelMarkIcon } from "../../components/models/ModelMarkIcon";
import { Notice } from "../../components/Notice";
import { SettingsGroup } from "../../components/settings/SettingsRows";
import { spaceQueries, useSave } from "../../lib/query/query";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import { errorText } from "../../lib/query/user-error";
import type { ConnectableProvider, RoleModelOption } from "./role-model-picker";
import { RoleModelPicker, rolePickerTrigger } from "./role-model-picker";

export type ModelRoleConnectIntent = {
  /** Only the main role's empty first slot takes the new connection's model on connect. */
  makeDefault: boolean;
  onConnected: (choice: ModelRoleChoice) => Promise<void>;
};

type Props = {
  userId: string;
  spaceId: string;
  /** The account's list, or the Space's own when it overrides models. */
  scope: SettingsScope;
  credentials: ModelCredential[];
  modelRole?: ModelRole;
  title: string;
  hideHeading?: boolean;
  /** What runs when the first slot is empty. */
  defaultLabel: string;
  providers: ConnectableProvider[];
  /** Connection-aware names, such as "Claude subscription" or a compatible server's host. */
  providerLabel: (provider: string) => string;
  onConnect: (provider: ConnectableProvider, intent: ModelRoleConnectIntent) => void;
  /** Opens one connection's dialog. */
  onManage: (provider: string, credentialId: string) => void;
  /** Opens one model's settings on the connection that runs it. */
  onManageModel?: (choice: { provider: string; modelId: string; credentialId: string }) => void;
  /** Offer effort on each row whose model can think. */
  thinking?: boolean;
  onChanged?: () => void;
  /** The connection form, when it was opened from this list. */
  panel?: ReactNode;
  /** Sits at the end of the heading row. */
  headerAction?: ReactNode;
  /** Extra items in the first row's menu. */
  primaryMenuItems?: ReactNode;
};

let blankImage: HTMLImageElement | undefined;
const emptyDragImage = () => {
  blankImage ??= Object.assign(new Image(), {
    src: "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==",
  });
  return blankImage;
};

const choiceOf = (option: RoleModelOption): ModelRoleChoice => ({
  provider: option.provider,
  modelId: option.id,
  ...(option.creditOfferingId ? { creditOfferingId: option.creditOfferingId } : {}),
  ...(option.credentialId ? { credentialId: option.credentialId } : {}),
});

/** One role's saved list, read through the same cache entry its settings list keeps fresh. */
export function useModelRole(
  account: { userId: string; spaceId: string } | null,
  scope: SettingsScope,
  role: ModelRole,
) {
  const rpc = useSpaceRpc();
  const userId = account?.userId ?? "";
  const spaceId = account?.spaceId ?? "";
  const input = { role, expectedUserId: userId, scope };
  return useQuery({
    queryKey: spaceQueries(userId, spaceId).models.role.queryKey({ input }),
    queryFn: () => rpc.models.role(input, { context: { spaceId } }),
    enabled: Boolean(account),
  }).data;
}

/** One ordered list per model purpose: the first row runs, the rest take over in order. */
export function ModelRoleSettings({
  userId,
  spaceId,
  scope,
  credentials,
  modelRole: role = "main",
  title,
  hideHeading,
  defaultLabel,
  providers,
  providerLabel,
  onConnect,
  onManage,
  onManageModel,
  thinking,
  onChanged,
  panel,
  headerAction,
  primaryMenuItems,
}: Props) {
  const rpc = useSpaceRpc();
  const queryClient = useQueryClient();
  const { t } = useLingui();
  const { controller, catalogQuery, catalogueFailed } = useMemo(() => {
    const queries = spaceQueries(userId, spaceId);
    // Approval includes decision models. Computer can use the main catalogue without
    // the main-only CLI setup entries or models that explicitly lack image input.
    const catalogInput = {
      role: role === "approval" ? "approval" : "main",
      expectedUserId: userId,
    } as const;
    const catalogQuery = {
      queryKey: queries.models.forRole.queryKey({ input: catalogInput }),
      queryFn: () => rpc.models.forRole(catalogInput, { context: { spaceId } }),
      staleTime: 5 * 60_000,
    };
    const input = { role, expectedUserId: userId, scope };
    const settingsKey = queries.models.role.queryKey({ input });
    const settings = queryClient.getQueryData(settingsKey);
    const catalog = queryClient.getQueryData(catalogQuery.queryKey);
    let catalogFailed = false;
    const forRole = (entries: NonNullable<typeof catalog>) =>
      role === "computer"
        ? entries.filter((entry) => !entry.cliSetup && modelSupportsRole(entry, role))
        : entries;
    const controller = createModelRoleSettings(
      {
        load: () =>
          queryClient.fetchQuery({
            queryKey: settingsKey,
            queryFn: () => rpc.models.role(input, { context: { spaceId } }),
            staleTime: 0,
          }),
        catalog: async () => {
          catalogFailed = false;
          try {
            return forRole(await queryClient.fetchQuery(catalogQuery));
          } catch (error) {
            const cached = queryClient.getQueryData(catalogQuery.queryKey);
            catalogFailed = !cached;
            if (!cached) throw error;
            return forRole(cached);
          }
        },
        save: async (patch) => {
          const saved = await rpc.models.setRole({ ...input, ...patch }, { context: { spaceId } });
          queryClient.setQueryData(settingsKey, saved);
          return saved;
        },
      },
      JSON.stringify([window.location.origin, userId, spaceId, scope, role]),
      settings && catalog ? { settings, catalog: forRole(catalog) } : undefined,
    );
    return { controller, catalogQuery, catalogueFailed: () => catalogFailed };
  }, [queryClient, rpc, userId, spaceId, scope, role]);
  const { dataUpdatedAt: catalogUpdatedAt } = useQuery({ ...catalogQuery, enabled: false });
  const state = useSyncExternalStore(controller.subscribe, controller.snapshot);
  // The list as it reads mid-drag: the dragged row moves through it, and the order saves on drop.
  const [drag, setDrag] = useState<{
    key: string;
    from: ModelRoleChoice[];
    order: ModelRoleChoice[];
  } | null>(null);
  // After a connection the slot's picker reopens on that provider's models.
  const [reopen, setReopen] = useState<{
    slot: "primary" | number | "add";
    query: string;
    key: number;
  } | null>(null);
  const settings = state.settings;
  const primary = settings?.primary ?? null;
  const backups = settings?.backups ?? [];
  const rows = primary ? [primary, ...backups] : backups;
  const entryFor = (choice: ModelBackupChoice) =>
    catalogEntryFor(state.catalog, choice.provider, choice.modelId);
  const localizedCatalog = state.catalog.map(localizeModelEntry);
  const toRoleOption = (
    choice: ReturnType<typeof connectedBackupOptions>[number],
  ): RoleModelOption => ({
    ...(entryFor(choice) ?? {
      provider: choice.provider,
      id: choice.modelId,
      label: choice.label,
      billing: "",
    }),
    creditOfferingId: choice.creditOfferingId,
    ...(choice.creditOfferingId ? { label: choice.label } : {}),
    providerName: choice.creditOfferingId ? t`Included` : choice.connectionName,
    ...(choice.credentialId ? { credentialId: choice.credentialId } : {}),
  });
  // Grouped by the connection that runs them. Personal CLI connections can only run as the main
  // primary model, never as backups or other roles.
  const options: RoleModelOption[] = connectedBackupOptions(
    localizedCatalog,
    credentials,
    role === "computer",
    false,
  ).map(toRoleOption);
  const cliPrimaryOptions: RoleModelOption[] =
    role === "main"
      ? connectedBackupOptions(localizedCatalog, credentials, false, true)
          .filter(
            (choice) =>
              !options.some(
                (existing) =>
                  existing.provider === choice.provider &&
                  existing.id === choice.modelId &&
                  existing.credentialId === choice.credentialId,
              ),
          )
          .map(toRoleOption)
      : [];
  const queries = spaceQueries(userId, spaceId);
  const organizationQueries = queries.models.organizationConnections;
  const organizationQuery = useQuery({
    ...organizationQueries.available.queryOptions(),
    enabled: role === "main",
  });
  const overridesQuery = useQuery({
    ...queries.spaceSettings.overrides.queryOptions(),
    enabled: role === "main" && scope === "account",
  });
  const {
    connections: organizationConnections,
    selectedId: organizationId,
    selected: organizationChoice,
    loading: organizationUnknown,
  } = organizationModelRoleState(role, scope, overridesQuery.data, organizationQuery.data);
  // Another session can replace the organization selection and the saved main model in one save.
  // Connections also change which models a role can run, so the cached catalogue is dropped
  // when they do; reopening the screen on its own keeps it.
  const connected = useRef(credentials);
  useEffect(() => {
    if (connected.current !== credentials) {
      connected.current = credentials;
      void queryClient.invalidateQueries({
        queryKey: spaceQueries(userId, spaceId).models.forRole.key(),
      });
    }
    void controller.load();
  }, [controller, credentials, organizationId]);
  // A retry from another role can restore the catalogue for a row that failed. A catalogue-only
  // failure leaves the settings editable, so the error alone marks the row stale.
  useEffect(() => {
    const { stale, error } = controller.snapshot();
    if (catalogUpdatedAt && catalogueFailed() && (stale || error)) void controller.load();
  }, [controller, catalogUpdatedAt, catalogueFailed]);
  const organizationOptions: RoleModelOption[] = organizationConnections.map((connection) => ({
    provider: connection.provider,
    id: connection.modelId,
    label: connection.label,
    billing: "",
    providerName: t`Organization`,
    credentialId: organizationChoiceKey(connection.id),
  }));
  const primaryOptions = [...options, ...cliPrimaryOptions, ...organizationOptions];
  const backupProviders = filterRoleConnectProviders(providers, state.catalog, false);
  const primaryProviders = filterRoleConnectProviders(providers, state.catalog, role === "main");
  const selectOrganization = useSave({
    failed: t`Could not save organization model`,
    save: (id: string | null, client) => client.models.organizationConnections.select({ id }),
    stale: [organizationQueries.available.key(), queries.me.key()],
    onSaved: () => onChanged?.(),
  });
  const pickPrimary = (option: RoleModelOption | null) => {
    const chosen = organizationChoiceId(option?.credentialId);
    if (chosen) return selectOrganization.run(chosen);
    // Saving a main model replaces the organization model on the server.
    void setPrimary(option ? choiceOf(option) : null).then(() =>
      organizationId ? organizationQuery.refetch() : undefined,
    );
  };
  // A pinned row runs on its connection; others on the provider's newest.
  const connectionFor = (choice: ModelRoleChoice) => connectionForModelChoice(credentials, choice);
  const thinkingLevelsFor = (choice: ModelRoleChoice) =>
    thinking
      ? modelThinkingLevels(connectionFor(choice), entryFor(choice), choice.modelId).filter(
          (level) => level !== "off",
        )
      : [];
  const providerName = (choice: ModelRoleChoice) => {
    const named =
      (choice.creditOfferingId ? t`Included` : undefined) ||
      (choice.credentialId &&
        options.find((option) => option.credentialId === choice.credentialId)?.providerName);
    if (named) return named;
    const entry = entryFor(choice);
    return entry?.managed
      ? modelConnectionNames(localizeModelEntry(entry)).providerName
      : providerLabel(choice.provider);
  };
  // What runs when the member chose no first model; named in the empty row and offered to
  // return to from the picker.
  const deployment = settings?.deploymentPrimary ?? null;
  // The deployment pays for its default, so it reads as included rather than as a provider bill.
  const deploymentSource = deployment
    ? settings?.deploymentIncluded
      ? t`Included`
      : providerName(deployment)
    : undefined;
  const usesOfferingLabel = (choice: ModelBackupChoice & { creditOfferingId?: string }) =>
    Boolean(
      choice.creditOfferingId ||
        (choice === deployment && (role === "main" || settings?.deploymentIncluded)),
    );
  const modelLabel = (choice: ModelBackupChoice & { creditOfferingId?: string }) =>
    (usesOfferingLabel(choice) ? entryFor(choice)?.offeringLabel : undefined) ??
    entryFor(choice)?.label ??
    choice.modelId;
  const busy = state.busy || state.stale || !settings;
  // Picks build their change from the settings loaded when they save, so a reload in flight
  // does not lock them; moves and removals use the rows on screen and wait for it.
  const pickerLocked = state.stale || !settings || organizationUnknown;

  async function save(
    update: (current: ModelRoleSettingsValue) => Partial<ModelRoleSettingsValue>,
  ) {
    await controller.save(update);
    onChanged?.();
  }
  // The first row is the primary; moving a fallback there promotes it. When the primary
  // goes, the next fallback takes over, or the deployment's default runs.
  const commit = (next: ModelRoleChoice[]) => save((current) => modelRoleListPatch(current, next));
  const hiddenPrimaryCount = organizationId && primary ? 1 : 0;
  const isCliChoice = (choice: ModelRoleChoice) =>
    connectionFor(choice)?.authKind === "cli" || entryFor(choice)?.auth === "cli";
  const canMove = (index: number, target: number) =>
    canMoveModelRoleRow(rows, index, target, hiddenPrimaryCount, isCliChoice);
  // A replaced row is found by its model in the loaded list, since a reload may reorder it.
  const place = (slot: ModelRoleChoice | "add", choice: ModelRoleChoice) =>
    save((current) => {
      const list = current.primary ? [current.primary, ...current.backups] : current.backups;
      // A pick made from rows that were still catching up may already be in the loaded
      // list; it keeps its place rather than moving and displacing the main model.
      if (list.some((item) => sameModelRoleChoice(item, choice))) return {};
      const at = slot === "add" ? -1 : list.findIndex((item) => sameModelRoleChoice(item, slot));
      return modelRoleListPatch(
        current,
        at < 0 ? [...list, choice] : list.map((item, index) => (index === at ? choice : item)),
      );
    });
  const setThinking = (target: ModelRoleChoice, level: ThinkingLevel | null) =>
    save((current) => modelRoleThinkingPatch(current, target, level));
  const setPrimary = (choice: ModelRoleChoice | null) =>
    save((current) => ({
      primary: choice,
      backups: choice
        ? current.backups.filter((item) => !sameModelRoleChoice(item, choice))
        : current.backups,
    }));
  const move = (index: number, target: number) => {
    if (!canMove(index, target)) return;
    const next = [...rows];
    const [item] = next.splice(index, 1);
    next.splice(target, 0, item!);
    void commit(next);
  };
  // The pointer's half of the hovered row decides the side, so repeated events settle.
  const dragOver = (target: ModelRoleChoice, after: boolean) => {
    if (!drag || modelRoleChoiceKey(target) === drag.key) return;
    const order = drag.order.filter((item) => modelRoleChoiceKey(item) !== drag.key);
    const dragged = drag.order.find((item) => modelRoleChoiceKey(item) === drag.key)!;
    const insertAt = order.indexOf(target) + (after ? 1 : 0);
    order.splice(insertAt, 0, dragged);
    if (order.some((item, index) => index > 0 && isCliChoice(item))) return;
    if (order.some((item, index) => item !== drag.order[index])) setDrag({ ...drag, order });
  };
  // A drop over a list that reloaded mid-drag is dropped rather than saving the old rows.
  const drop = () => {
    const unchanged = (list: ModelRoleChoice[]) =>
      list.length === rows.length &&
      list.every((item, index) => sameModelRoleChoice(item, rows[index]!));
    if (drag && unchanged(drag.from) && !unchanged(drag.order)) void commit(drag.order);
    setDrag(null);
  };
  const remove = (index: number) => void commit(rows.filter((_, item) => item !== index));
  const connectFor = (slot: "primary" | number | "add") => (provider: ConnectableProvider) =>
    onConnect(provider, {
      // Behind an organization model, the new connection waits for a pick that replaces it.
      makeDefault: role === "main" && slot === "primary" && !primary && !organizationId,
      onConnected: async (choice) => {
        await controller.load();
        onChanged?.();
        setReopen({ slot, query: providerName(choice), key: Date.now() });
      },
    });
  const reopenFor = (slot: "primary" | number | "add") =>
    reopen?.slot === slot ? { query: reopen.query, key: reopen.key } : undefined;

  const canAdd = (primary || deployment || organizationId) && backups.length < MAX_MODEL_BACKUPS;
  // Order only means something once there is more than one row.
  const ordered = rows.length + (primary ? 0 : 1) > 1;
  const rowClass = `flex min-h-[52px] items-center gap-2.5 py-2 pe-2 ${ordered ? "ps-2" : "ps-3"}`;
  const number = (index: number) => (
    <span className="grid size-5 shrink-0 place-items-center rounded-md bg-accent text-label text-muted-foreground">
      {index + 1}
    </span>
  );

  const organizationName = organizationChoice?.label ?? t`Unavailable organization model`;
  const organizationSource = organizationChoice ? t`Organization` : undefined;
  const organizationCurrent = organizationChoice && {
    provider: organizationChoice.provider,
    modelId: organizationChoice.modelId,
    credentialId: organizationChoiceKey(organizationChoice.id),
  };
  // Blank until loaded, so an unloaded role never reads as unconfigured.
  const defaultName = !settings ? "\u00a0" : deployment ? modelLabel(deployment) : defaultLabel;
  const optionsLabel = (name: string) => t`${name} options`;

  return (
    <div className="mb-8" data-testid={`model-role-${role}`}>
      <SettingsGroup
        as="ol"
        title={hideHeading ? undefined : title}
        action={hideHeading ? undefined : headerAction}
      >
        {organizationId || !primary ? (
          <li
            className={`${rowClass} ${ordered ? "ps-8" : ""}`}
            data-testid={organizationId ? "model-role-organization" : "model-role-default"}
          >
            {ordered ? number(0) : null}
            <RoleModelPicker
              trigger={rolePickerTrigger(
                organizationId ? organizationName : defaultName,
                organizationId ? organizationSource : deploymentSource,
                organizationChoice || deployment ? (
                  <ModelMarkIcon
                    mark={modelMark(
                      organizationChoice
                        ? {
                            provider: organizationChoice.provider,
                            modelId: organizationChoice.modelId,
                            modelLabel: organizationChoice.label,
                          }
                        : {
                            provider: deployment?.provider,
                            modelId: deployment?.modelId,
                            modelLabel: defaultName,
                          },
                    )}
                    className="size-4 shrink-0 text-foreground"
                  />
                ) : undefined,
              )}
              label={hideHeading && !organizationId ? defaultLabel : t`Change ${title}`}
              options={primaryOptions}
              current={organizationId ? organizationCurrent : (deployment ?? undefined)}
              providers={primaryProviders}
              disabled={pickerLocked || selectOrganization.pending}
              onPick={pickPrimary}
              onConnect={connectFor("primary")}
              reopen={reopenFor("primary")}
              onReopened={() => setReopen(null)}
            />
            {organizationId || (deployment && primaryMenuItems) ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon"
                      className="shrink-0 text-muted-foreground"
                      aria-label={optionsLabel(
                        organizationId ? (organizationChoice?.label ?? title) : defaultName,
                      )}
                      disabled={organizationId ? selectOrganization.pending : busy}
                    />
                  }
                >
                  <MoreHorizontal />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-[200px]">
                  {organizationId ? (
                    <DropdownMenuItem
                      variant="destructive"
                      onClick={() => selectOrganization.run(null)}
                    >
                      <Trans>Remove</Trans>
                    </DropdownMenuItem>
                  ) : (
                    primaryMenuItems
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </li>
        ) : null}
        {(drag?.order ?? rows).map((choice, index) => {
          if (index < hiddenPrimaryCount) return null;
          const dragged = drag?.key === modelRoleChoiceKey(choice);
          const isPrimary = Boolean(primary) && index === 0;
          const name = modelLabel(choice);
          const offset = primary ? 0 : 1;
          const connection = connectionFor(choice);
          const onLevels = thinkingLevelsFor(choice);
          const defaultThinking = onLevels.length
            ? modelDefaultThinkingLevel(connection, choice.modelId, onLevels)
            : null;
          const thinkingLevels: ThinkingLevel[] =
            onLevels.length && defaultThinking === "off" ? ["off", ...onLevels] : onLevels;
          const effectiveThinking = choice.thinkingLevel ?? defaultThinking;
          const thinkingLabel = effectiveThinking ? thinkingLevelLabel(effectiveThinking) : "";
          const mark = modelMark({
            provider: choice.provider,
            modelId: choice.modelId,
            modelLabel: name,
          });
          return (
            <li
              key={modelRoleChoiceKey(choice)}
              className={`${rowClass} ${dragged ? "relative z-10 rounded-lg bg-card shadow-lg ring-1 ring-border" : ""}`}
              data-testid={`model-role-row-${index + offset + 1}`}
              draggable={rows.length > 1 && !busy && !organizationId}
              onDragStart={(event) => {
                event.dataTransfer.effectAllowed = "move";
                // The row itself moves through the list, so the browser's translucent copy is hidden.
                event.dataTransfer.setDragImage(emptyDragImage(), 0, 0);
                setDrag({ key: modelRoleChoiceKey(choice), from: rows, order: rows });
              }}
              onDragEnd={() => setDrag(null)}
              onDragOver={(event) => {
                if (!drag) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                const box = event.currentTarget.getBoundingClientRect();
                dragOver(choice, event.clientY > box.top + box.height / 2);
              }}
              onDrop={(event) => {
                event.preventDefault();
                drop();
              }}
            >
              {ordered ? (
                <>
                  <GripVertical
                    aria-hidden
                    className={`size-3.5 shrink-0 text-muted-foreground/60 ${rows.length > 1 ? "cursor-grab" : "invisible"}`}
                  />
                  {number(index + offset)}
                </>
              ) : null}
              <RoleModelPicker
                trigger={rolePickerTrigger(
                  name,
                  providerName(choice),
                  <ModelMarkIcon mark={mark} className="size-4 shrink-0 text-foreground" />,
                )}
                label={t`Change ${name}`}
                options={isPrimary ? primaryOptions : options}
                current={choice}
                defaultOption={
                  isPrimary && role !== "main" && deployment
                    ? { label: modelLabel(deployment), included: settings?.deploymentIncluded }
                    : undefined
                }
                providers={isPrimary ? primaryProviders : backupProviders}
                disabled={pickerLocked}
                onPick={(option) =>
                  isPrimary
                    ? pickPrimary(option)
                    : option
                      ? void place(choice, choiceOf(option))
                      : void setPrimary(null)
                }
                onConnect={connectFor(isPrimary ? "primary" : index)}
                reopen={reopenFor(isPrimary ? "primary" : index)}
                onReopened={() => setReopen(null)}
              />
              {thinkingLevels.length ? (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    aria-label={t`Thinking: ${thinkingLabel} (${name})`}
                    disabled={busy}
                    render={
                      <Button
                        variant="secondary"
                        size="xs"
                        className="shrink-0 rounded-full font-normal text-muted-foreground"
                      />
                    }
                  >
                    {thinkingLabel}
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuGroup>
                      <DropdownMenuLabel>
                        <Trans>Thinking</Trans>
                      </DropdownMenuLabel>
                      <DropdownMenuRadioGroup
                        value={effectiveThinking ?? ""}
                        onValueChange={(value) => {
                          const next = value as ThinkingLevel;
                          void setThinking(choice, next === defaultThinking ? null : next);
                        }}
                      >
                        {thinkingLevels.map((level) => (
                          <DropdownMenuRadioItem key={level} value={level}>
                            {thinkingLevelLabel(level)}
                          </DropdownMenuRadioItem>
                        ))}
                      </DropdownMenuRadioGroup>
                    </DropdownMenuGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon"
                      className="shrink-0 text-muted-foreground"
                      aria-label={optionsLabel(name)}
                      disabled={busy}
                    />
                  }
                >
                  <MoreHorizontal />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-[200px]">
                  {rows.length > 1 ? (
                    <>
                      <DropdownMenuItem
                        disabled={!canMove(index, index - 1)}
                        onClick={() => move(index, index - 1)}
                      >
                        <Trans>Move up</Trans>
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={!canMove(index, index + 1)}
                        onClick={() => move(index, index + 1)}
                      >
                        <Trans>Move down</Trans>
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                    </>
                  ) : null}
                  {isPrimary && primaryMenuItems ? (
                    <>
                      {primaryMenuItems}
                      <DropdownMenuSeparator />
                    </>
                  ) : null}
                  {connection &&
                  onManageModel &&
                  modelSettingsEditable(connection, entryFor(choice), choice.modelId) ? (
                    <DropdownMenuItem
                      onClick={() =>
                        onManageModel({
                          provider: choice.provider,
                          modelId: choice.modelId,
                          credentialId: connection.id,
                        })
                      }
                    >
                      <Trans>Manage model</Trans>
                    </DropdownMenuItem>
                  ) : null}
                  {connection ? (
                    <DropdownMenuItem onClick={() => onManage(connection.provider, connection.id)}>
                      <Trans>Manage provider</Trans>
                    </DropdownMenuItem>
                  ) : null}
                  <DropdownMenuItem variant="destructive" onClick={() => remove(index)}>
                    <Trans>Remove</Trans>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </li>
          );
        })}
        {canAdd ? (
          <li>
            <RoleModelPicker
              trigger={
                <button
                  type="button"
                  className="flex w-full items-center gap-2 rounded-b-xl px-3 py-3 text-start text-body text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
                >
                  <Plus className="size-4" aria-hidden />
                  <Trans>Add fallback</Trans>
                </button>
              }
              label={t`Add fallback`}
              options={options.filter((option) =>
                rows.every((row) => !sameModelRoleChoice(row, choiceOf(option))),
              )}
              providers={backupProviders}
              disabled={pickerLocked}
              onPick={(option) => (option ? void place("add", choiceOf(option)) : null)}
              onConnect={connectFor("add")}
              reopen={reopenFor("add")}
              onReopened={() => setReopen(null)}
            />
          </li>
        ) : null}
      </SettingsGroup>
      {panel}
      {organizationQuery.error || overridesQuery.error ? (
        <Notice tone="error" className="mt-2">
          {errorText(
            organizationQuery.error ?? overridesQuery.error,
            t`Could not load organization models`,
          )}{" "}
          <Button
            variant="text"
            onClick={() =>
              void Promise.all([
                organizationQuery.error && organizationQuery.refetch(),
                overridesQuery.error && overridesQuery.refetch(),
              ])
            }
          >
            <Trans>Retry</Trans>
          </Button>
        </Notice>
      ) : null}
      {state.error ? (
        <Notice tone="error" className="mt-2">
          {state.error}{" "}
          <Button variant="text" disabled={state.busy} onClick={() => void controller.load()}>
            <Trans>Retry</Trans>
          </Button>
        </Notice>
      ) : null}
    </div>
  );
}
