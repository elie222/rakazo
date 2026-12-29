import type { MenuAction, MenuComponentRef } from "@expo/ui/community/menu";
import { MenuView } from "@expo/ui/community/menu";
import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type {
  ModelCatalogEntry,
  ModelCredential,
  ModelRole,
  ModelRoleChoice,
  ModelRoleView,
  RpcInput,
  RpcPath,
  ModelRoleSettings as Settings,
  SettingsScope,
  ThinkingLevel,
} from "@rakazo/contracts";
import {
  backupChoiceKey,
  canAddModelRoleChoice,
  canMoveModelRoleRow,
  connectedBackupOptions,
  filterRoleConnectProviders,
  MAX_MODEL_BACKUPS,
  modelConnectionNames,
  modelRoleChoiceKey,
  roleConnectionNames,
  roleModelLabel,
  withConnectionName,
} from "@rakazo/contracts";
import {
  catalogEntryFor,
  connectionForModelChoice,
  createCachedModelRoleSettings,
  MODEL_ROLE_CATALOG_STALE_MS,
  modelDefaultThinkingLevel,
  modelMark,
  modelRoleCatalogRole,
  modelRoleFallbackPatch,
  modelRoleListPatch,
  modelRolePrimaryPatch,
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
import { useQuery } from "@tanstack/react-query";
import type { Href } from "expo-router";
import type { ReactNode } from "react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, Platform, StyleSheet, Text, View } from "react-native";
import type { RpcArgs } from "../../lib/api/api";
import { captureApiRequestContext, currentApiBase, rpc } from "../../lib/api/api";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import type { ModelPickerRequest } from "../../lib/models/model-picker-selection";
import { useLiveModelPicker } from "../../lib/models/model-picker-selection";
import {
  native,
  useMobileTokens,
  useResolvedAppearance,
  useThemedStyles,
} from "../../lib/native/native";
import { queryClient, rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { NativeSymbol } from "../native/native-symbol";
import { SettingsGroup, SettingsRow } from "../settings/settings-group";
import { ModelMarkIcon } from "./model-mark";

export type ConnectableProvider = { id: string; name: string; baseUrl?: string; auth?: string };

export type ModelConnectIntent = {
  /** Only the main model's empty first slot takes the new connection's model on connect. */
  makeDefault: boolean;
  /** Returns the picker to continue in, narrowed to the new connection. */
  onConnected: (choice: ModelRoleChoice) => Promise<Href | undefined>;
};

type Slot = ModelRoleChoice | "primary" | "empty" | "add";

const connectKey = (provider: ConnectableProvider) =>
  `connect:${provider.id}:${provider.baseUrl ?? ""}`;

/** One ordered list per model purpose: the first row runs, the rest take over in order. */
export function ModelRoleSettings({
  userId,
  spaceId,
  scope,
  modelRole: role,
  credentials,
  title,
  hideHeading,
  defaultLabel,
  providers,
  openPicker,
  pickerRoute,
  connectRoute,
  onManage,
  onManageModel,
  onChanged,
  onSettingsChange,
}: {
  userId: string;
  /** The Space the calls go to; a Space scope edits its override. */
  spaceId: string;
  scope: SettingsScope;
  modelRole: ModelRole;
  credentials: ModelCredential[];
  title: string;
  hideHeading?: boolean;
  /** What runs when the first slot is empty. */
  defaultLabel: string;
  /** Providers without a connection, offered at the end of the picker. */
  providers: ConnectableProvider[];
  openPicker: (request: ModelPickerRequest) => string;
  /** Registers a picker that continues from another screen and returns its route. */
  pickerRoute: (request: ModelPickerRequest) => Href;
  /** Registers a connect flow and returns the screen that runs it. */
  connectRoute: (provider: ConnectableProvider, intent: ModelConnectIntent) => Href;
  /** Opens one connection's screen. */
  onManage: (credential: ModelCredential) => void;
  /** Opens one model's settings on the connection that runs it. */
  onManageModel: (credential: ModelCredential, modelId: string) => void;
  /** The main model's first slot is the space default, which other settings read. */
  onChanged?: () => void;
  /** Lets the parent screen react to the loaded role view (e.g. whether the main model sees images). */
  onSettingsChange?: (settings: ModelRoleView | null) => void;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const styles = useThemedStyles(createStyles);
  const apiBase = currentApiBase();
  const { controller, send, catalogQuery, onCatalogUpdated } = useMemo(() => {
    const requestContext = captureApiRequestContext(spaceId);
    const send = async <P extends RpcPath>(proc: P, input: RpcInput<P>) =>
      rpc(proc, ...([input, { requestContext: await requestContext }] as RpcArgs<P>));
    const target = { role, expectedUserId: userId };
    const catalogInput = { role: modelRoleCatalogRole(role), expectedUserId: userId } as const;
    const catalogQuery = {
      ...rpcQuery("models/forRole", catalogInput, spaceId),
      staleTime: MODEL_ROLE_CATALOG_STALE_MS,
    };
    const settingsQuery = {
      ...rpcQuery("models/role", { ...target, scope }, spaceId),
      staleTime: 0,
    };
    const { controller, onCatalogUpdated } = createCachedModelRoleSettings({
      role,
      scopeKey: JSON.stringify([apiBase, userId, spaceId, scope, role]),
      cachedSettings: queryClient.getQueryData(settingsQuery.queryKey),
      cachedCatalog: queryClient.getQueryData(catalogQuery.queryKey),
      loadSettings: () => queryClient.fetchQuery(settingsQuery),
      loadCatalog: () => queryClient.fetchQuery(catalogQuery),
      getCachedCatalog: () => queryClient.getQueryData(catalogQuery.queryKey),
      saveSettings: async (patch) => {
        const saved = await send("models/setRole", { ...target, ...patch, scope });
        queryClient.setQueryData(settingsQuery.queryKey, saved);
        return saved;
      },
    });
    return { send, catalogQuery, onCatalogUpdated, controller };
  }, [apiBase, userId, spaceId, scope, role]);
  const { dataUpdatedAt: catalogUpdatedAt } = useQuery(
    { ...catalogQuery, enabled: false },
    queryClient,
  );
  useEffect(() => {
    onCatalogUpdated(catalogUpdatedAt);
  }, [onCatalogUpdated, catalogUpdatedAt]);
  const state = useSyncExternalStore(controller.subscribe, controller.snapshot);
  const error = state.error;
  useEffect(() => {
    if (error) AccessibilityInfo.announceForAccessibility(error);
  }, [error]);

  const settings = state.settings;
  useEffect(() => {
    onSettingsChange?.(settings);
  }, [onSettingsChange, settings]);
  const primary = settings?.primary ?? null;
  const backups = settings?.backups ?? [];
  const rows = primary ? [primary, ...backups] : backups;
  const busy = state.busy || state.stale || !settings;
  const entryFor = (choice: ModelRoleChoice) =>
    catalogEntryFor(state.catalog, choice.provider, choice.modelId);
  const localizedCatalog = state.catalog.map(localizeModelEntry);
  const options = connectedBackupOptions(localizedCatalog, credentials, role === "computer", false);
  const primaryOptions =
    role === "main" ? connectedBackupOptions(localizedCatalog, credentials, false, true) : options;
  // What runs when the member chose no first model; named in the empty row.
  const deployment = state.settings?.deploymentPrimary ?? null;
  const modelLabel = (choice: ModelRoleChoice) =>
    roleModelLabel(
      choice,
      entryFor(choice),
      connectionFor(choice),
      choice === deployment && (role === "main" || !!settings?.deploymentIncluded),
    );
  /** The row's own connection, or the provider's newest for rows that name none. */
  const connectionFor = (choice: ModelRoleChoice) => connectionForModelChoice(credentials, choice);
  const namesFor = (choice: ModelRoleChoice) =>
    roleConnectionNames(choice, primaryOptions, t`Included`, (providerName) =>
      modelConnectionNames(
        localizeModelEntry(
          entryFor(choice) ?? {
            provider: choice.provider,
            providerName:
              providerName ??
              providers.find((provider) => provider.id === choice.provider)?.name ??
              choice.provider,
          },
        ),
        choice.credentialId ? connectionFor(choice) : undefined,
        credentials,
      ),
    );
  const deploymentName = deployment ? modelLabel(deployment) : null;
  // The deployment pays for its default, so it reads as included rather than as a provider bill.
  const included = state.settings?.deploymentIncluded ? t`Included` : undefined;

  const organizationRead = rpcQuery("models/organizationConnections/available", undefined, spaceId);
  const organizationQuery = useScreenQuery(organizationRead, { enabled: role === "main" });
  const overridesQuery = useScreenQuery(rpcQuery("spaceSettings/overrides", undefined, spaceId), {
    enabled: role === "main" && scope === "account",
  });
  const {
    connections: organizationConnections,
    selectedId: organizationId,
    selected: organizationChoice,
    loading: organizationUnknown,
  } = organizationModelRoleState(role, scope, overridesQuery.data, organizationQuery.data);
  useEffect(() => {
    void controller.load();
  }, [controller, credentials, organizationId]);
  const selectOrganization = useSave({
    target: { scope: "space", spaceId },
    save: (id: string | null, sendSave) =>
      sendSave("models/organizationConnections/select", { id }),
    stale: [organizationRead.queryKey, rpcQuery("me", undefined, spaceId).queryKey],
    onSaved: () => onChanged?.(),
  });
  const hiddenPrimaryCount = organizationId && primary ? 1 : 0;
  const locked = busy || selectOrganization.pending || organizationUnknown;

  const thinkingLevelsFor = (choice: ModelRoleChoice) =>
    role === "main"
      ? modelThinkingLevels(connectionFor(choice), entryFor(choice), choice.modelId).filter(
          (level) => level !== "off",
        )
      : [];

  async function save(update: (current: Settings) => Partial<Settings>) {
    let primaryChanged = false;
    await controller.save((current) => {
      const patch = update(current);
      primaryChanged = "primary" in patch;
      return patch;
    });
    if (role === "main" && primaryChanged) onChanged?.();
  }
  const setPrimary = (choice: ModelRoleChoice | null) =>
    save((current) => modelRolePrimaryPatch(current, choice));
  const place = (slot: ModelRoleChoice | "add", choice: ModelRoleChoice) =>
    save((current) => modelRoleFallbackPatch(current, slot, choice));
  // The first entry becomes the primary; with none, the deployment's default runs.
  const commit = (next: ModelRoleChoice[]) => save((current) => modelRoleListPatch(current, next));

  const setThinking = (target: ModelRoleChoice, level: ThinkingLevel | null) =>
    save((current) => modelRoleThinkingPatch(current, target, level));

  /** After a connection, the same slot's picker shows only that connection's models. */
  type Narrowed = {
    choice: ModelRoleChoice;
    credentials: ModelCredential[];
    /** Loaded after the connection, so account-specific models it unlocks are listed. */
    catalog: ModelCatalogEntry[];
    selected: boolean;
  };

  function pickerRequest(slot: Slot, narrowed?: Narrowed): ModelPickerRequest {
    const primarySlot = slot === "primary" || slot === "empty";
    const includeCli = role === "main" && primarySlot;
    const all = narrowed
      ? connectedBackupOptions(
          narrowed.catalog.map(localizeModelEntry),
          narrowed.credentials,
          role === "computer",
          includeCli,
        )
      : includeCli
        ? primaryOptions
        : options;
    const pool = all.filter(
      (option) => !narrowed || option.credentialId === narrowed.choice.credentialId,
    );
    const current = narrowed
      ? narrowed.selected
        ? narrowed.choice
        : undefined
      : slot === "primary"
        ? primary
        : typeof slot === "object"
          ? slot
          : undefined;
    const others =
      typeof slot === "object" ? rows.filter((row) => !sameModelRoleChoice(row, slot)) : rows;
    const offerDefault = primarySlot && role !== "main" && !narrowed && deployment !== null;
    const offerOrganization = primarySlot && !narrowed;
    // A row that names no connection is checked on its provider's first connection.
    const currentKey = current
      ? modelRoleChoiceKey(
          current.credentialId || current.creditOfferingId
            ? current
            : (pool.find((option) => backupChoiceKey(option) === backupChoiceKey(current)) ??
                current),
        )
      : undefined;
    const picks = new Map(pool.map((option) => [modelRoleChoiceKey(option), option]));
    return {
      title: slot === "add" ? t`Add fallback` : title,
      connectionNotice: narrowed ? t`Provider connected. Choose a model.` : undefined,
      selectedKey:
        offerOrganization && organizationId
          ? organizationChoiceKey(organizationId)
          : (currentKey ?? (offerDefault ? "default" : "")),
      choices: [
        ...(offerDefault
          ? [
              {
                key: "default",
                label: included
                  ? withConnectionName(deploymentName ?? defaultLabel, included)
                  : (deploymentName ?? defaultLabel),
                modelLabel: deploymentName ?? defaultLabel,
                detail: included,
              },
            ]
          : []),
        ...pool
          .filter((option) => primarySlot || canAddModelRoleChoice(option, others))
          .map((option) => ({
            key: modelRoleChoiceKey(option),
            label: withConnectionName(
              option.label,
              option.creditOfferingId ? t`Included` : option.connectionName,
            ),
            modelLabel: option.label,
            providerLabel: option.creditOfferingId ? t`Included` : option.connectionName,
            provider: option.provider,
            modelId: option.modelId,
          })),
        ...(offerOrganization
          ? organizationConnections.map((entry) => ({
              key: organizationChoiceKey(entry.id),
              label: withConnectionName(entry.label, t`Organization`),
              title: entry.label,
              providerLabel: t`Organization`,
              provider: entry.provider,
              modelId: entry.modelId,
            }))
          : []),
      ],
      connectChoices: narrowed
        ? undefined
        : filterRoleConnectProviders(providers, state.catalog, includeCli).map((provider) => ({
            key: connectKey(provider),
            label: provider.name,
            modelLabel: provider.name,
          })),
      continueTo: (choice) => {
        const provider = providers.find((entry) => connectKey(entry) === choice.key);
        if (!provider) return undefined;
        // Only the main model's empty first slot takes the connection itself as its model.
        // Behind an organization model, the new connection waits for a pick that replaces it.
        const makeDefault = role === "main" && slot === "empty" && !organizationId;
        return connectRoute(provider, {
          makeDefault,
          onConnected: async (connected) => {
            await queryClient.cancelQueries({ queryKey: catalogQuery.queryKey });
            await queryClient.invalidateQueries({ queryKey: catalogQuery.queryKey });
            const [fresh] = await Promise.all([send("models/credentials", {}), controller.load()]);
            const next = pickerRequest(slot, {
              choice: connected,
              credentials: fresh,
              catalog: controller.snapshot().catalog,
              selected: makeDefault,
            });
            return next.choices.length ? pickerRoute(next) : undefined;
          },
        });
      },
      onSelect: (choice) => {
        const chosen = organizationChoiceId(choice.key);
        if (chosen) {
          selectOrganization.run(chosen);
          return;
        }
        if (choice.key === "default") {
          void setPrimary(null);
          return;
        }
        const option = picks.get(choice.key);
        if (!option) return;
        const picked: ModelRoleChoice = {
          provider: option.provider,
          modelId: option.modelId,
          ...(option.creditOfferingId ? { creditOfferingId: option.creditOfferingId } : {}),
          ...(option.credentialId ? { credentialId: option.credentialId } : {}),
        };
        // Saving a main model replaces the organization model on the server.
        if (primarySlot && organizationId)
          void setPrimary(picked).then(() => organizationQuery.refetch());
        else if (!current || !sameModelRoleChoice(current, picked))
          void (primarySlot ? setPrimary(picked) : place(slot, picked));
      },
    };
  }

  const openRolePicker = useLiveModelPicker(openPicker, (slot: Slot) => pickerRequest(slot));
  function pick(slot: Slot) {
    if (!locked) openRolePicker(slot);
  }

  function act(index: number, id: string) {
    if (locked) return;
    const choice = rows[index];
    if (!choice) return;
    if (id.startsWith("thinking:")) {
      void setThinking(choice, (id.slice("thinking:".length) || null) as ThinkingLevel | null);
    } else if (id === "moveUp" || id === "moveDown") {
      const target = index + (id === "moveUp" ? -1 : 1);
      if (target < hiddenPrimaryCount || target >= rows.length) return;
      const next = [...rows];
      next.splice(target, 0, ...next.splice(index, 1));
      void commit(next);
    } else if (id === "manageModel") {
      const connection = connectionFor(choice);
      if (connection) onManageModel(connection, choice.modelId);
    } else if (id === "manage") {
      const connection = connectionFor(choice);
      if (connection) onManage(connection);
    } else if (id === "remove") {
      void commit(rows.filter((_, item) => item !== index));
    }
  }

  if (!settings && !state.error) return null;
  const offset = primary ? 0 : 1;
  const organizationName = organizationChoice?.label ?? t`Unavailable organization model`;
  // Order only means something once there is more than one row.
  const ordered = rows.length + offset > 1;
  const number = (index: number) => (
    <Text style={styles.number} accessibilityElementsHidden importantForAccessibility="no">
      {index + 1}
    </Text>
  );
  return (
    <SettingsGroup accessibilityLabel={title} label={hideHeading ? undefined : title}>
      {organizationId && settings ? (
        <View key="organization" style={rowMenuStyles.row}>
          <View style={rowMenuStyles.content}>
            <SettingsRow
              accessibilityRole="button"
              leading={ordered ? number(0) : undefined}
              title={organizationName}
              detail={organizationChoice ? t`Organization` : undefined}
              disabled={locked}
              onPress={() => pick("empty")}
              accessibilityActions={[{ name: "remove", label: t`Remove` }]}
              onAccessibilityAction={() => {
                if (!locked) selectOrganization.run(null);
              }}
            />
          </View>
          <RowMenuButton
            title={organizationName}
            connection={organizationChoice ? t`Organization` : ""}
            actions={[
              {
                id: "remove",
                title: t`Remove`,
                image: "minus.circle",
                attributes: { destructive: true },
              },
            ]}
            disabled={locked}
            onAction={() => selectOrganization.run(null)}
          />
        </View>
      ) : null}
      {primary || organizationId || !settings ? null : (
        <SettingsRow
          key="empty"
          chevron="right"
          leading={
            deployment ? (
              <View style={styles.leading}>
                {ordered ? number(0) : null}
                <ModelMarkIcon
                  mark={modelMark({
                    provider: deployment.provider,
                    modelId: deployment.modelId,
                    modelLabel: deploymentName ?? undefined,
                  })}
                  size={18}
                  color={tokens.foreground}
                />
              </View>
            ) : ordered ? (
              number(0)
            ) : undefined
          }
          title={deploymentName ?? defaultLabel}
          detail={deployment ? (included ?? namesFor(deployment).providerName) : undefined}
          disabled={locked}
          onPress={() => pick("empty")}
        />
      )}
      {rows.map((choice, index) => {
        if (index < hiddenPrimaryCount) return null;
        const name = modelLabel(choice);
        const connection = connectionFor(choice);
        const onLevels = thinkingLevelsFor(choice);
        const defaultThinking = onLevels.length
          ? modelDefaultThinkingLevel(connection, choice.modelId, onLevels)
          : null;
        const thinkingLevels: ThinkingLevel[] =
          onLevels.length && defaultThinking === "off" ? ["off", ...onLevels] : onLevels;
        const effectiveThinking = thinkingLevels.length
          ? (choice.thinkingLevel ?? defaultThinking)
          : null;
        const thinkingMenu: MenuAction[] = thinkingLevels.length
          ? [
              {
                id: "thinking",
                title: t`Thinking`,
                image: "brain",
                subactions: thinkingLevels.map((level) => ({
                  // MenuView reports an empty id as the title, so keep a prefix.
                  id: `thinking:${level === defaultThinking ? "" : level}`,
                  title: thinkingLevelLabel(level),
                  state: level === effectiveThinking ? "on" : "off",
                })),
              },
            ]
          : [];
        const isCliChoice = (row: ModelRoleChoice) =>
          connectionFor(row)?.authKind === "cli" || entryFor(row)?.auth === "cli";
        const actions: MenuAction[] = [
          ...thinkingMenu,
          ...(canMoveModelRoleRow(rows, index, index - 1, hiddenPrimaryCount, isCliChoice)
            ? [{ id: "moveUp", title: t`Move up`, image: "arrow.up" as const }]
            : []),
          ...(canMoveModelRoleRow(rows, index, index + 1, hiddenPrimaryCount, isCliChoice)
            ? [{ id: "moveDown", title: t`Move down`, image: "arrow.down" as const }]
            : []),
          ...(connection && modelSettingsEditable(connection, entryFor(choice), choice.modelId)
            ? [{ id: "manageModel", title: t`Manage model`, image: "slider.horizontal.3" as const }]
            : []),
          ...(connection
            ? [{ id: "manage", title: t`Manage provider`, image: "gearshape" as const }]
            : []),
          {
            id: "remove",
            title: t`Remove`,
            image: "minus.circle",
            attributes: { destructive: true },
          },
        ];
        const accessibilityActions = actions.flatMap((action) =>
          action.subactions
            ? action.subactions.map((sub) => ({
                name: sub.id ?? sub.title,
                label: t`Thinking: ${ph({ level: sub.title })}`,
              }))
            : action.attributes?.disabled
              ? []
              : [{ name: action.id ?? action.title, label: action.title }],
        );
        const { connectionName } = namesFor(choice);
        const detail = [
          connectionName,
          ...(effectiveThinking ? [thinkingLevelLabel(effectiveThinking)] : []),
        ].join(", ");
        const mark = modelMark({
          provider: choice.provider,
          modelId: choice.modelId,
          modelLabel: name,
        });
        return (
          <View key={modelRoleChoiceKey(choice)} style={rowMenuStyles.row}>
            <View style={rowMenuStyles.content}>
              <SettingsRow
                accessibilityRole="button"
                leading={
                  <View style={styles.leading}>
                    {ordered ? number(index + offset) : null}
                    <ModelMarkIcon mark={mark} size={18} color={tokens.foreground} />
                  </View>
                }
                title={name}
                detail={detail}
                disabled={locked}
                onPress={() => pick(primary && index === 0 ? "primary" : choice)}
                accessibilityActions={accessibilityActions}
                onAccessibilityAction={({ nativeEvent }) => act(index, nativeEvent.actionName)}
              />
            </View>
            <RowMenuButton
              title={name}
              connection={connectionName}
              actions={actions}
              disabled={locked}
              onAction={(id) => act(index, id)}
            />
          </View>
        );
      })}
      {(primary || deployment || organizationId) && backups.length < MAX_MODEL_BACKUPS ? (
        <SettingsRow
          key="add"
          title={t`Add fallback`}
          tinted
          disabled={locked}
          onPress={() => pick("add")}
        />
      ) : null}
      {organizationQuery.error || overridesQuery.error ? (
        <SettingsRow
          key="organization-retry"
          title={t`Retry`}
          detail={errorText(
            organizationQuery.error ?? overridesQuery.error,
            t`Could not load organization models`,
          )}
          onPress={() =>
            void Promise.all([
              organizationQuery.error && organizationQuery.refetch(),
              overridesQuery.error && overridesQuery.refetch(),
            ])
          }
        />
      ) : null}
      {selectOrganization.error && !state.error ? (
        <Text key="organization-error" accessibilityRole="alert" style={styles.error}>
          {errorText(selectOrganization.error, t`Could not save organization model`)}
        </Text>
      ) : null}
      {error ? (
        <Text key="error" accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
      {state.error ? (
        <SettingsRow
          key="retry"
          title={t`Retry`}
          disabled={state.busy}
          onPress={() => void controller.load()}
        />
      ) : null}
    </SettingsGroup>
  );
}

export function RowMenuButton({
  title,
  connection,
  actions,
  onAction,
  disabled = false,
}: {
  title: string;
  connection: string;
  actions: MenuAction[];
  onAction: (id: string) => void;
  disabled?: boolean;
}) {
  const menu = useRef<MenuComponentRef>(null);
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const colorScheme = useResolvedAppearance();
  const button = (
    <View
      accessible
      accessibilityRole="button"
      accessibilityLabel={t`${ph({ name: withConnectionName(title, connection) })} options`}
      accessibilityState={{ disabled }}
      accessibilityActions={
        Platform.OS === "android" && !disabled ? [{ name: "activate" }] : undefined
      }
      onAccessibilityAction={
        Platform.OS === "android"
          ? ({ nativeEvent }) => {
              if (!disabled && nativeEvent.actionName === "activate") menu.current?.show();
            }
          : undefined
      }
      style={rowMenuStyles.buttonInner}
    >
      <NativeSymbol
        ios="ellipsis"
        android="ellipsis-horizontal"
        color={tokens.mutedForeground}
        size={20}
      />
    </View>
  );
  return disabled ? (
    <View style={rowMenuStyles.button}>{button}</View>
  ) : (
    <MenuView
      ref={menu}
      colorScheme={colorScheme}
      title={title}
      actions={actions}
      onPressAction={({ nativeEvent }) => onAction(nativeEvent.event)}
      style={rowMenuStyles.button}
    >
      {button}
    </MenuView>
  );
}

/** A long-press native menu around a full-width row. */
export function RowMenu({
  title,
  actions,
  onAction,
  children,
}: {
  title: string;
  actions: MenuAction[];
  onAction: (id: string) => void;
  children: ReactNode;
}) {
  const colorScheme = useResolvedAppearance();
  // Native menu hosts size to their contents, so measure outside the host.
  const [width, setWidth] = useState<number>();
  return (
    <View
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      style={rowMenuStyles.fullWidth}
    >
      <MenuView
        shouldOpenOnLongPress
        colorScheme={colorScheme}
        title={title}
        actions={actions}
        onPressAction={({ nativeEvent }) => onAction(nativeEvent.event)}
        style={rowMenuStyles.fullWidth}
      >
        <View style={{ width }}>{children}</View>
      </MenuView>
    </View>
  );
}

export const rowMenuStyles = StyleSheet.create({
  fullWidth: { width: "100%" },
  row: { flexDirection: "row", alignItems: "center" },
  content: { flex: 1 },
  button: { borderRadius: 22, overflow: "hidden", marginEnd: 16 },
  buttonInner: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
});

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    leading: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
    },
    number: {
      minWidth: 16,
      color: native.secondaryLabel,
      fontSize: 15,
      fontVariant: ["tabular-nums"],
    },
    error: {
      color: tokens.destructive,
      fontSize: 15,
      paddingHorizontal: 16,
      paddingVertical: 10,
    },
  });
}
