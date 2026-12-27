import { useLingui } from "@lingui/react/macro";
import type { ModelRoleView } from "@rakazo/contracts";
import {
  canonicalPiProviderId,
  compatibleEndpointPresets,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  providerDisplayName,
  savedCompatibleEndpointMatches,
} from "@rakazo/contracts";
import {
  isFirstModelConnection,
  MAIN_MODEL_PROVIDER_OPTIONS,
  modelMark,
  popularModelProvidersFirst,
} from "@rakazo/core";
import { fetchFresh } from "@rakazo/core/query";
import { localizeModelEntry, moreModelsSection } from "@rakazo/i18n/model-provider";
import { bestEffort } from "@rakazo/logging/best-effort";
import { isCancelledError, useQuery } from "@tanstack/react-query";
import type { Href } from "expo-router";
import { useFocusEffect, useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, ScrollView, StyleSheet, Text } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { MediaModelSettings } from "../../components/models/media-model-settings";
import { ModelMarkIcon } from "../../components/models/model-mark";
import { ModelProviders } from "../../components/models/model-providers";
import type {
  ConnectableProvider,
  ModelConnectIntent,
} from "../../components/models/model-role-settings";
import { ModelRoleSettings } from "../../components/models/model-role-settings";
import { ResponseTimeoutRow } from "../../components/models/response-timeout-row";
import { SettingsGroup, SettingsRow } from "../../components/settings/settings-group";
import { SpaceBotsModel } from "../../components/settings/space-bots-model";
import { LoadFailure } from "../../components/ui/load-failure";
import type { MobileBot, MobileModel, MobileModelCredential } from "../../lib/api/mobile-types";
import { useSpaceChanges } from "../../lib/api/roster-signals";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import { CallKeyboardContext } from "../../lib/calls/call-keyboard-context";
import { useSideInsets } from "../../lib/layout/side-insets";
import type { ModelConnectionRequest } from "../../lib/models/model-connection-request";
import {
  closeModelConnection,
  openModelConnection,
} from "../../lib/models/model-connection-request";
import type { ModelPickerRequest } from "../../lib/models/model-picker-selection";
import { closeModelPicker, openModelPicker } from "../../lib/models/model-picker-selection";
import { native, useThemedStyles } from "../../lib/native/native";
import type { SaveSend } from "../../lib/query/query";
import { queryClient, rpcQuery, useSave } from "../../lib/query/query";
import { ACCOUNT_SETTINGS, settingsTarget } from "../../lib/query/settings-target";

const noModels: MobileModel[] = [];
const noCredentials: MobileModelCredential[] = [];
const noBots: MobileBot[] = [];

/**
 * The main and approval model lists; connecting a provider opens its own screen. Opened with a
 * Space, it edits that Space's override instead of the account's.
 */
export default function Models() {
  const params = useLocalSearchParams<{ spaceId?: string }>();
  const target = useMemo(() => settingsTarget(params.spaceId), [params.spaceId]);
  // A Space's override is read from that Space even when another one is selected.
  const spaceId = target.scope === "space" ? target.spaceId : undefined;
  const sideInsets = useSideInsets();
  const rootAvoidsKeyboard = useContext(CallKeyboardContext);
  const styles = useThemedStyles(createModelsStyles);
  const router = useRouter();
  const { t } = useLingui();
  const me =
    useQuery({ ...rpcQuery("me", undefined, spaceId), enabled: false }, queryClient).data ?? null;
  const catalog =
    useQuery({ ...rpcQuery("models/list", undefined, spaceId), enabled: false }, queryClient)
      .data ?? noModels;
  const credentials =
    useQuery(
      {
        ...rpcQuery("models/credentials", undefined, spaceId),
        enabled: false,
      },
      queryClient,
    ).data ?? noCredentials;
  const bots =
    useQuery({ ...rpcQuery("bots/list", undefined, spaceId), enabled: false }, queryClient).data ??
    noBots;
  const mediaRead = rpcQuery("models/media", { scope: target.scope }, spaceId);
  const media = useQuery({ ...mediaRead, enabled: false }, queryClient).data ?? null;
  const organizationModelsRead = rpcQuery(
    "models/organizationConnections/available",
    undefined,
    spaceId,
  );
  const organizationModels =
    useQuery({ ...organizationModelsRead, enabled: false }, queryClient).data ?? null;
  const [loadError, setLoadError] = useState<string | null>(null);
  const [moreModelsOpen, setMoreModelsOpen] = useState(false);
  const [mainRole, setMainRole] = useState<ModelRoleView | null>(null);
  const openedRef = useRef(false);
  const pickerRequestRef = useRef<string | null>(null);
  const connectionRequestRef = useRef<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);

  useEffect(
    () => () => {
      if (pickerRequestRef.current) closeModelPicker(pickerRequestRef.current);
      if (connectionRequestRef.current) closeModelConnection(connectionRequestRef.current);
    },
    [],
  );

  /** Opening shares a read already in flight; after a change, the answer must come from a new one. */
  const load = useCallback(
    async (reuse = false) => {
      try {
        await Promise.all([
          fetchFresh(queryClient, rpcQuery("me", undefined, spaceId), { reuse }),
          fetchFresh(queryClient, rpcQuery("models/list", undefined, spaceId), {
            reuse,
          }),
          fetchFresh(queryClient, rpcQuery("models/credentials", undefined, spaceId), {
            reuse,
          }),
          // Without the bot list only the bot model notice is missing.
          fetchFresh(queryClient, rpcQuery("bots/list", undefined, spaceId), { reuse }).catch(
            () => undefined,
          ),
          // Without it only the image and video model rows are missing.
          bestEffort(
            "read the image and video models",
            fetchFresh(queryClient, rpcQuery("models/media", { scope: target.scope }, spaceId), {
              reuse,
            }),
          ),
          // Without it a member with a shared org model falls back to personal provider setup.
          bestEffort(
            "read available organization models",
            fetchFresh(
              queryClient,
              rpcQuery("models/organizationConnections/available", undefined, spaceId),
              { reuse },
            ),
          ),
        ]);
        setLoadError(null);
      } catch (err) {
        // A newer read replaced this one and reports for both.
        if (!isCancelledError(err)) setLoadError(errorText(err, t`Could not load model settings`));
      }
    },
    [spaceId, target.scope, t],
  );

  // Open pickers share these reads while the settings screen is behind them.
  const focused = useIsFocused();
  useSpaceChanges("preferences", () => load(), focused || pickerOpen);

  useFocusEffect(
    useCallback(() => {
      const pickerId = pickerRequestRef.current;
      if (pickerId) {
        closeModelPicker(pickerId);
        pickerRequestRef.current = null;
        setPickerOpen(false);
      }
      void load(!openedRef.current || pickerId !== null);
      openedRef.current = true;
    }, [load]),
  );

  function pickerRoute(request: ModelPickerRequest) {
    if (pickerRequestRef.current) closeModelPicker(pickerRequestRef.current);
    const requestId = openModelPicker(request);
    pickerRequestRef.current = requestId;
    setPickerOpen(true);
    return { pathname: "/model-picker", params: { requestId } } as const;
  }

  function pushModelPicker(request: ModelPickerRequest) {
    const route = pickerRoute(request);
    router.push(route);
    return route.params.requestId;
  }

  function connectionRoute(request: ModelConnectionRequest): Href {
    if (connectionRequestRef.current) closeModelConnection(connectionRequestRef.current);
    const requestId = openModelConnection(request);
    connectionRequestRef.current = requestId;
    setPickerOpen(false);
    return { pathname: "/model-connection", params: { requestId } };
  }

  // Connecting from a picker always adds a connection.
  const connectRoute = (provider: ConnectableProvider, intent: ModelConnectIntent) =>
    connectionRoute({
      provider: provider.id,
      baseUrl: provider.baseUrl,
      credentialId: null,
      target,
      ...intent,
    });
  const manage = (credential: MobileModelCredential) =>
    router.push(
      connectionRoute({
        provider: credential.provider,
        credentialId: credential.id,
        makeDefault: false,
        target,
      }),
    );

  const manageModel = (credential: MobileModelCredential, modelId: string) =>
    router.push({
      pathname: "/model-settings",
      params: { credentialId: credential.id, modelId, ...(spaceId ? { spaceId } : {}) },
    });

  /** Every provider, popular first, plus the hosted presets of the compatible one. */
  const allProviders = (() => {
    const grouped = new Map<string, ConnectableProvider>();
    for (const entry of catalog) {
      if (grouped.has(entry.provider)) continue;
      grouped.set(entry.provider, {
        id: entry.provider,
        name: providerDisplayName(localizeModelEntry(entry)),
        ...(entry.auth ? { auth: entry.auth } : {}),
      });
    }
    const all = [...grouped.values()];
    for (const preset of compatibleEndpointPresets(catalog))
      all.push({ id: OPENAI_COMPATIBLE_PROVIDER_ID, name: preset.name, baseUrl: preset.baseUrl });
    return popularModelProvidersFirst(
      all,
      (provider) => provider.id,
      (provider) => provider.name,
    );
  })();

  // Deployment-funded providers stay listed so people can still add their own key.
  const providers = (() => {
    const connected = new Set(credentials.map((entry) => canonicalPiProviderId(entry.provider)));
    const savedPreset = (baseUrl: string) =>
      credentials.some(
        (entry) =>
          entry.provider === OPENAI_COMPATIBLE_PROVIDER_ID &&
          savedCompatibleEndpointMatches(entry.baseUrl ?? "", baseUrl),
      );
    return allProviders.filter((provider) =>
      provider.baseUrl
        ? !savedPreset(provider.baseUrl)
        : !connected.has(canonicalPiProviderId(provider.id)),
    );
  })();

  const providerKey = (provider: ConnectableProvider) =>
    `connect:${provider.id}:${provider.baseUrl ?? ""}`;
  /** Adds a connection, even for a provider that has one, without touching any list. */
  function addProvider() {
    pushModelPicker({
      title: t`Add provider`,
      selectedKey: "",
      choices: allProviders.map((provider) => ({
        key: providerKey(provider),
        label: provider.name,
        modelLabel: provider.name,
      })),
      onSelect: () => undefined,
      continueTo: (choice) => {
        const provider = allProviders.find((entry) => providerKey(entry) === choice.key);
        return provider
          ? connectionRoute({
              provider: provider.id,
              baseUrl: provider.baseUrl,
              credentialId: null,
              makeDefault: false,
              target,
            })
          : undefined;
      },
    });
  }

  // Connections belong to the account, so renaming and removing them go to the selected Space.
  const connectionChange = useSave({
    target: ACCOUNT_SETTINGS,
    save: async (
      input: { action: (send: SaveSend) => Promise<unknown>; failure: string },
      send,
    ) => {
      await input.action(send);
    },
    onSaved: () => load(),
    onFailed: () => load(),
  });
  const error = connectionChange.error
    ? errorText(connectionChange.error, connectionChange.input?.failure)
    : null;
  function changeConnection(action: (send: SaveSend) => Promise<unknown>, failure: string) {
    connectionChange.run({ action, failure });
  }

  /** Curated top providers shown directly on first-time setup, reusing the desktop ordering and names. */
  const popularFirstOptions = useMemo(() => {
    const byId = new Map<string, MobileModel>();
    for (const entry of catalog) {
      if (entry.auth === "cli") continue;
      if (!byId.has(entry.provider)) byId.set(entry.provider, entry);
    }
    return MAIN_MODEL_PROVIDER_OPTIONS.filter((option) => byId.has(option.provider)).map(
      (option) => ({
        key: option.auth ? `${option.provider}:${option.auth}` : option.provider,
        provider: option.provider,
        auth: option.auth,
        label:
          option.apiLabel ??
          providerDisplayName(
            localizeModelEntry(byId.get(option.provider) ?? { provider: option.provider }),
            option.auth,
          ),
      }),
    );
  }, [catalog]);

  function openMoreProvidersFirstTime() {
    pushModelPicker({
      title: t`More providers`,
      selectedKey: "",
      choices: allProviders.map((provider) => ({
        key: providerKey(provider),
        label: provider.name,
        modelLabel: provider.name,
      })),
      onSelect: () => undefined,
      continueTo: (choice) => {
        const provider = allProviders.find((entry) => providerKey(entry) === choice.key);
        return provider
          ? connectionRoute({
              provider: provider.id,
              baseUrl: provider.baseUrl,
              credentialId: null,
              makeDefault: true,
              target,
            })
          : undefined;
      },
    });
  }

  // Only the first visit waits; a revisit paints what it saw last and refreshes behind it.
  if (
    (!me || (me.needsModel && target.scope === "account" && credentials === noCredentials)) &&
    !loadError
  ) {
    return (
      <SafeAreaView edges={["bottom"]} style={[styles.screen, styles.centered]}>
        <ActivityIndicator color={native.secondaryLabel} />
      </SafeAreaView>
    );
  }

  const failure = error ?? loadError;
  const shownError = error ?? (me ? loadError : null);
  const firstConnection = isFirstModelConnection(
    target.scope,
    me?.needsModel || me?.starterCredits,
    credentials.length,
  );
  const { mainSeesImages, hasMoreModels, moreModelSummary } = moreModelsSection(mainRole, media);
  const hasOrganizationModels = (organizationModels?.connections.length ?? 0) > 0;
  const shared = {
    credentials,
    providers,
    openPicker: pushModelPicker,
    pickerRoute,
    connectRoute,
    onManage: manage,
    onManageModel: manageModel,
    userId: me?.userId ?? "",
    spaceId: target.scope === "space" ? target.spaceId : (me?.spaceId ?? ""),
    scope: target.scope,
  };
  const computerModelSection = (
    <ModelRoleSettings
      {...shared}
      modelRole="computer"
      title={t`Computer-use model`}
      defaultLabel={
        mainSeesImages ? t`Same as main model` : t`Choose a model that can see the screen`
      }
    />
  );
  return (
    <SafeAreaView edges={["bottom"]} style={styles.screen}>
      <ScrollView
        style={sideInsets}
        contentContainerStyle={styles.content}
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets={!rootAvoidsKeyboard}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        {failure && !me ? (
          <LoadFailure
            message={failure}
            onRetry={() => {
              connectionChange.reset();
              setLoadError(null);
              void load();
            }}
          />
        ) : shownError ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {shownError}
          </Text>
        ) : null}
        {me ? (
          <>
            {firstConnection && !hasOrganizationModels && popularFirstOptions.length > 0 ? (
              <>
                <SettingsGroup label={t`Connect a model`}>
                  {popularFirstOptions.map((option) => (
                    <SettingsRow
                      key={option.key}
                      accessibilityRole="button"
                      chevron="right"
                      leading={
                        <ModelMarkIcon
                          mark={modelMark({ provider: option.provider })}
                          size={20}
                          color={native.label}
                        />
                      }
                      title={option.label}
                      onPress={() =>
                        router.push(
                          connectionRoute({
                            provider: option.provider,
                            auth: option.auth,
                            credentialId: null,
                            makeDefault: true,
                            target,
                          }),
                        )
                      }
                    />
                  ))}
                </SettingsGroup>
                <SettingsGroup>
                  <SettingsRow
                    accessibilityRole="button"
                    chevron="right"
                    title={t`More providers`}
                    onPress={openMoreProvidersFirstTime}
                  />
                </SettingsGroup>
              </>
            ) : (
              <ModelRoleSettings
                {...shared}
                modelRole="main"
                title={firstConnection ? t`Connect a model` : t`Main model`}
                hideHeading={firstConnection}
                defaultLabel={firstConnection ? t`Connect a model` : t`Choose a model`}
                onChanged={() => void load()}
                onSettingsChange={setMainRole}
              />
            )}
            {me.needsModel ? null : (
              <SpaceBotsModel bots={bots} spaceId={spaceId} onSwitched={() => load()} />
            )}
            {firstConnection ? null : (
              <ModelRoleSettings
                {...shared}
                modelRole="approval"
                title={t`Approval model`}
                defaultLabel={t`Choose a model`}
              />
            )}
            {!firstConnection && !mainSeesImages ? computerModelSection : null}
            {/* Connections are the account's in every Space, so a Space's override lists only its models. */}
            {target.scope === "account" && !firstConnection ? (
              <ModelProviders
                catalog={catalog}
                credentials={credentials}
                onManage={manage}
                onAdd={addProvider}
                onRename={(credential, label) =>
                  changeConnection(
                    (send) => send("models/rename", { credentialId: credential.id, label }),
                    t`Could not update name`,
                  )
                }
                onDisconnect={(credential) =>
                  changeConnection(
                    (send) =>
                      send("models/disconnect", {
                        provider: credential.provider,
                        credentialId: credential.id,
                      }),
                    t`Could not disconnect this provider`,
                  )
                }
              />
            ) : null}
            {/* Starter credits already run a model before the first connection. */}
            {target.scope === "account" &&
            (!firstConnection || me.starterCredits) &&
            me.modelResponseTimeoutMinutes !== undefined ? (
              <ResponseTimeoutRow
                value={me.modelResponseTimeoutMinutes}
                onChange={(responseTimeoutMinutes) =>
                  changeConnection(
                    (send) =>
                      send("preferences/update", {
                        modelResponseTimeoutMinutes: responseTimeoutMinutes,
                      }),
                    t`Could not save response timeout`,
                  )
                }
                disabled={connectionChange.pending}
              />
            ) : null}
            {!firstConnection && hasMoreModels ? (
              <>
                <SettingsGroup accessibilityLabel={t`More models`}>
                  <SettingsRow
                    accessibilityRole="button"
                    accessibilityState={{ expanded: moreModelsOpen }}
                    chevron={moreModelsOpen ? "down" : "right"}
                    title={t`More models`}
                    detail={moreModelSummary}
                    onPress={() => setMoreModelsOpen((open) => !open)}
                  />
                </SettingsGroup>
                {moreModelsOpen && mainSeesImages ? computerModelSection : null}
              </>
            ) : null}
            {media ? (
              <MediaModelSettings
                view={media}
                target={target}
                scope={target.scope}
                readKey={mediaRead.queryKey}
                openPicker={pushModelPicker}
                visible={!firstConnection && moreModelsOpen}
              />
            ) : null}
          </>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}

function createModelsStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: native.page,
    },
    centered: {
      alignItems: "center",
      justifyContent: "center",
    },
    content: {
      width: "100%",
      padding: 20,
      gap: 24,
      paddingBottom: 40,
    },
    error: {
      color: tokens.destructive,
      fontSize: 14,
    },
  });
}
