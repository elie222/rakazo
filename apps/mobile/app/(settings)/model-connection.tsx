import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useListSearch } from "@rakazo/chat-ui/hooks";
import { useCompatibleModelDiscovery } from "@rakazo/chat-ui/model-discovery";
import type { ModelApiProtocol, ModelHeaderRow, ThinkingLevel } from "@rakazo/contracts";
import {
  compatibleEndpointPresets,
  matchCompatibleEndpointPreset,
  modelConnectionNames,
  modelMenuLabels,
  modelRoutingDirty,
  modelRoutingForm,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  providerDisplayName,
  savedCompatibleEndpointMatches,
} from "@rakazo/contracts";
import {
  compatibleConnectionReady,
  compatibleModelRows,
  compatibleModelSearchText,
  connectionFormFields,
  connectionFormModelId,
  connectionModels,
  dataRetentionDirty,
  modelConnectionFormSecrets,
  modelConnectRequest,
  pickCliModelId,
  sameCompatibleModelEndpoint,
  sanitizeModelConnectionError,
  savedCompatibleModelIds,
} from "@rakazo/core";
import {
  localizeModelEntry,
  modelApiKeyAdvice,
  modelRefreshNotice,
} from "@rakazo/i18n/model-provider";
import { useFocusEffect, useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Alert,
  Keyboard,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { CliConnectionSection } from "../../components/models/cli-connection-section";
import { CompatibleEndpointForm } from "../../components/models/compatible-endpoint-form";
import { ConnectionModelList } from "../../components/models/connection-model-list";
import { DisclosureRow } from "../../components/models/model-connection-fields";
import { createModelsStyles } from "../../components/models/model-connection-styles";
import { StarterCreditRecoveryButton } from "../../components/models/starter-credit-recovery-button";
import { NativeActionButton } from "../../components/native/native-action-button";
import { NativeSymbol } from "../../components/native/native-symbol";
import {
  SettingsGroup,
  SettingsRow,
  SettingsSwitch,
} from "../../components/settings/settings-group";
import { MenuPicker } from "../../components/ui/menu-picker";
import type { MobileMe, MobileModel, MobileModelCredential } from "../../lib/api/mobile-types";
import { errorText } from "../../lib/api/user-error";
import { useSubscriptionSignIn } from "../../lib/auth/use-subscription-sign-in";
import { useSideInsets } from "../../lib/layout/side-insets";
import {
  MODEL_CONNECT_TIMEOUT_MS,
  modelConnectionRequest,
} from "../../lib/models/model-connection-request";
import { useConfirmModelDisconnect } from "../../lib/models/model-disconnect";
import { analyticsClient } from "../../lib/native/analytics-surface";
import { native, useThemedStyles } from "../../lib/native/native";
import { useScreenHeader } from "../../lib/navigation/screen-header";
import { useSave } from "../../lib/query/query";
import { ACCOUNT_SETTINGS, settingsRpc } from "../../lib/query/settings-target";

/** Connects or manages one provider for the model list that opened it. */
export default function ModelConnection() {
  const sideInsets = useSideInsets();
  const styles = useThemedStyles(createModelsStyles);
  const router = useRouter();
  const { requestId = "" } = useLocalSearchParams<{ requestId?: string }>();
  const [request] = useState(() => modelConnectionRequest(requestId));
  const makeDefault = request?.makeDefault ?? false;
  const target = request?.target ?? ACCOUNT_SETTINGS;
  // A Space's override connects through that Space, where makeDefault and sign-in apply.
  const rpc = useMemo(() => settingsRpc(target), [target]);
  // A new connection is managed by its id once it is saved, so later saves update it.
  const [credentialId, setCredentialId] = useState(request?.credentialId ?? null);
  const credentialIdRef = useRef(credentialId);
  const confirmModelDisconnect = useConfirmModelDisconnect();
  credentialIdRef.current = credentialId;
  const { t } = useLingui();
  const [catalog, setCatalog] = useState<MobileModel[]>([]);
  const [credentials, setCredentials] = useState<MobileModelCredential[]>([]);
  const [me, setMe] = useState<MobileMe | null>(null);
  const provider = request?.provider ?? "";
  // The provider whose optional personal-key form is open.
  const [ownKeyProvider, setOwnKeyProvider] = useState<string | null>(
    request?.auth === "key" ? request.provider : null,
  );
  const [modelId, setModelId] = useState("");
  const [enabledModelIds, setEnabledModelIds] = useState<string[]>([]);
  const [apiKey, setApiKey] = useState("");
  const [accountId, setAccountId] = useState("");
  const [gatewayId, setGatewayId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [region, setRegion] = useState("global");
  const [zeroDataRetention, setZeroDataRetention] = useState(false);
  const [baseUrl, setBaseUrl] = useState("");
  const [apiProtocol, setApiProtocol] = useState<ModelApiProtocol>("chat-completions");
  const [headerRows, setHeaderRows] = useState<ModelHeaderRow[] | null>(null);
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<"connect" | "disconnect" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const credential = credentials.find((entry) => entry.id === credentialId);
  const focused = useIsFocused();
  const isOpenAiCompatible = provider === OPENAI_COMPATIBLE_PROVIDER_ID;
  const endpointPresets = isOpenAiCompatible ? compatibleEndpointPresets(catalog) : [];
  const endpointPreset = matchCompatibleEndpointPreset(
    endpointPresets,
    request?.baseUrl ?? credential?.baseUrl,
  );
  const matchedEndpoint = matchCompatibleEndpointPreset(endpointPresets, baseUrl);
  const compatibleKeyRequired = Boolean(matchedEndpoint);
  const {
    discoverModels,
    modelProbe,
    probeError,
    probeLabels,
    probeModels,
    probing,
    resetOpenAiCompatibleProbe,
  } = useCompatibleModelDiscovery(
    focused && isOpenAiCompatible
      ? { baseUrl, apiKey, apiProtocol, headerRows, preset: matchedEndpoint, credential }
      : null,
    {
      enabledModelIds,
      request: (input) =>
        rpc("models/probeOpenAiCompatible", input, { timeoutMs: MODEL_CONNECT_TIMEOUT_MS }),
      errorMessage: (err) => connectionErrorText(err, t`Could not reach this model server`),
    },
  );

  const meRef = useRef<MobileMe | null>(null);
  meRef.current = me;

  function publishFeedback(next: { error?: string | null; notice?: string | null }) {
    const nextError = next.error ?? null;
    setError(nextError);
    setSavedNotice(next.notice ?? null);
    const message = nextError ?? next.notice ?? null;
    // VoiceOver keeps focus on the tapped button, so speak the result from here.
    if (message) AccessibilityInfo.announceForAccessibility(message);
  }

  const clearFeedback = () => publishFeedback({});

  const loadGeneration = useRef(0);

  const load = useCallback(
    async (preferred: { modelId?: string } = {}) => {
      if (!request) throw new Error(t`Could not load model settings`);
      const generation = ++loadGeneration.current;
      setError(null);
      const [nextMe, nextCatalog, nextCredentials] = await Promise.all([
        rpc("me"),
        rpc("models/list"),
        rpc("models/credentials"),
      ]);
      if (generation !== loadGeneration.current) return nextMe;
      const nextProvider = request.provider;
      const nextCredential = nextCredentials.find((entry) => entry.id === credentialIdRef.current);
      const nextModel = connectionFormModelId({
        catalog: nextCatalog,
        provider: nextProvider,
        credential: nextCredential,
        defaults: nextMe,
        current: preferred.modelId,
      });
      const fields = connectionFormFields({
        catalog: nextCatalog,
        provider: nextProvider,
        modelId: nextModel,
        credential: nextCredential,
        presetBaseUrl: request.baseUrl,
      });
      meRef.current = nextMe;
      setMe(nextMe);
      setCatalog(nextCatalog);
      setCredentials(nextCredentials);
      resetOpenAiCompatibleProbe();
      setModelId(nextModel);
      setHeaderRows(null);
      setEnabledModelIds(fields.enabledModelIds);
      setBaseUrl(fields.baseUrl);
      setApiProtocol(fields.apiProtocol);
      setThinkingLevel(fields.thinkingLevel);
      setAccountId(fields.accountId);
      setGatewayId(fields.gatewayId);
      setProjectId(fields.projectId ?? "");
      setRegion(fields.region ?? "global");
      setZeroDataRetention(fields.zeroDataRetention ?? false);
      return nextMe;
    },
    [request, resetOpenAiCompatibleProbe, rpc, t],
  );

  function adoptSavedCredential(saved: MobileModelCredential) {
    ++loadGeneration.current;
    setCredentials((current) => [...current.filter((entry) => entry.id !== saved.id), saved]);
  }

  function selectModel(id: string) {
    setModelId(id);
    setThinkingLevel(null);
  }

  const modelsForProvider = catalog.filter((entry) => entry.provider === provider);
  const selected = modelsForProvider.find((entry) => entry.id === modelId) ?? modelsForProvider[0];
  const signInSetup = selected?.signInSetup;
  const {
    oauth,
    pasteCode,
    setPasteCode,
    oauthPending,
    pageOpen,
    cancelOAuth,
    leaveSignIn,
    openSignInPage,
    openSignInSetup,
    startSubscriptionSignIn,
    submitOAuthCode,
  } = useSubscriptionSignIn({
    rpc,
    selected,
    thinkingLevel,
    makeDefault,
    scope: target.scope,
    credentialIdRef,
    setCredentialId,
    onSaved: adoptSavedCredential,
    modelId,
    load,
    finishConnecting: finishSaved,
    publishFeedback,
    clearFeedback,
  });

  const cancelInFlightWork = useCallback(() => {
    modelProbe.invalidate();
    leaveSignIn();
  }, [leaveSignIn, modelProbe]);

  useEffect(
    () => () => {
      cancelInFlightWork();
    },
    [cancelInFlightWork],
  );

  useFocusEffect(
    useCallback(() => {
      let active = true;
      const pendingLoad = load();
      const generation = loadGeneration.current;
      const isCurrent = () => active && generation === loadGeneration.current;
      void pendingLoad
        .catch((err: unknown) => {
          if (isCurrent()) {
            publishFeedback({
              error: errorText(err, t`Could not load model settings`),
            });
          }
        })
        .finally(() => {
          if (isCurrent()) setLoading(false);
        });
      return () => {
        active = false;
        cancelInFlightWork();
      };
    }, [cancelInFlightWork, load]),
  );

  const selectedEntry = localizeModelEntry(selected ?? { provider, providerName: "" });
  const selectedProviderLabel = credential
    ? modelConnectionNames(selectedEntry, credential).connectionName
    : (endpointPreset?.name ?? providerDisplayName(selectedEntry));
  const { needsRouting, needsGateway, needsProject, routingReady } = modelRoutingForm(
    selected?.routingFields,
    {
      accountId,
      gatewayId,
      projectId,
      region,
    },
    credential,
  );
  const compatibleRows = compatibleModelRows(
    savedCompatibleModelIds(credential, baseUrl),
    enabledModelIds,
    probeModels,
  );
  const menuLabels = modelMenuLabels(compatibleRows, probeLabels, t`Other model…`);
  const search = useListSearch(compatibleRows, {
    text: (id) => compatibleModelSearchText(menuLabels, id),
    id: (id) => id,
    selectedIds: [modelId, ...enabledModelIds],
  });
  const acceptsKey =
    selected?.auth !== "oauth" &&
    selected?.auth !== "cli" &&
    (Boolean(credential) || request?.auth !== "sign-in");
  const isCli = selected?.auth === "cli";
  const onCliModelsLoaded = useCallback((ids: string[], defaultModelId?: string) => {
    setEnabledModelIds(ids);
    setModelId((current) => pickCliModelId(ids, current, defaultModelId));
  }, []);
  const subscriptionSignIn =
    selected?.signIn !== undefined && (Boolean(credential) || request?.auth !== "key");
  const busy = pending !== null || oauthPending;
  const openAiCompatibleReady = compatibleConnectionReady({
    apiKey,
    baseUrl,
    modelId,
    headerRows,
    credential,
    keyRequired: compatibleKeyRequired,
  });
  const retentionDirty =
    selected !== undefined && dataRetentionDirty(selected, zeroDataRetention, credential);
  const gatewayDirty =
    modelRoutingDirty({ accountId, gatewayId, projectId, region }, credential) || retentionDirty;
  const gatewayOnlySave = (needsRouting || retentionDirty) && Boolean(credential) && !apiKey.trim();
  useScreenHeader({
    title: selectedProviderLabel || undefined,
    action:
      isOpenAiCompatible && selected
        ? {
            label: t`Save`,
            disabled: !openAiCompatibleReady,
            busy,
            onPress: () => void connectKey(),
          }
        : null,
  });

  function updateBaseUrl(nextBaseUrl: string) {
    setBaseUrl(nextBaseUrl);
    if (sameCompatibleModelEndpoint(baseUrl, nextBaseUrl)) return;
    // A typed key belongs to the endpoint it was entered for.
    if (baseUrl.trim()) setApiKey("");
    setHeaderRows(null);
    // A new endpoint starts with no model or ticks; the saved endpoint gets its saved ones back.
    setEnabledModelIds(savedCompatibleModelIds(credential, nextBaseUrl));
    setModelId(
      savedCompatibleEndpointMatches(nextBaseUrl, credential?.baseUrl)
        ? connectionFormModelId({ catalog, provider, credential })
        : "",
    );
    resetOpenAiCompatibleProbe();
    clearFeedback();
  }

  function updateApiProtocol(nextProtocol: ModelApiProtocol) {
    setApiProtocol(nextProtocol);
    resetOpenAiCompatibleProbe();
    clearFeedback();
  }

  function updateApiKey(nextApiKey: string) {
    setApiKey(nextApiKey);
    if (!matchedEndpoint?.publicModels && nextApiKey.trim() !== apiKey.trim()) {
      resetOpenAiCompatibleProbe();
    }
    clearFeedback();
  }

  function connectionErrorText(err: unknown, fallback: string): string {
    return sanitizeModelConnectionError(
      errorText(err, fallback),
      modelConnectionFormSecrets({ apiKey, headerRows }),
    );
  }

  const [reloadingModels, setReloadingModels] = useState(false);
  const refreshModels = useSave({
    target,
    save: (id: string, send) =>
      send(
        "models/refreshCliModels",
        { provider, credentialId: id, scope: target.scope },
        { timeoutMs: MODEL_CONNECT_TIMEOUT_MS },
      ),
    onSaved: async (result, id) => {
      if (credentialIdRef.current !== id) return;
      setReloadingModels(true);
      const notice = modelRefreshNotice(result.affectedNames);
      const reload = load();
      const generation = loadGeneration.current;
      const current = () => credentialIdRef.current === id && generation === loadGeneration.current;
      try {
        await reload;
        if (current()) publishFeedback({ notice });
      } catch (error) {
        if (current())
          publishFeedback({
            error: [notice, errorText(error, t`Could not load model settings`)].join(" "),
          });
      } finally {
        setReloadingModels(false);
      }
    },
    onFailed: (err) => publishFeedback({ error: errorText(err, t`Could not refresh models`) }),
  });

  const checkingModels = refreshModels.pending || reloadingModels;

  async function disconnectCredential() {
    if (!credential) return;
    cancelOAuth();
    clearFeedback();
    setPending("disconnect");
    try {
      await rpc("models/disconnect", {
        provider: selected?.provider ?? credential.provider,
        credentialId: credential.id,
      });
      publishFeedback({
        notice: t`Disconnected ${ph({ provider: selectedProviderLabel })}.`,
      });
      router.back();
    } catch (err) {
      publishFeedback({
        error: errorText(err, t`Could not disconnect this provider`),
      });
    } finally {
      setPending(null);
    }
  }

  async function connectKey() {
    if (!selected) return;
    const connect = modelConnectRequest({
      form: {
        apiKey,
        modelId,
        enabledModelIds,
        baseUrl,
        apiProtocol,
        headerRows,
        thinkingLevel,
        accountId,
        gatewayId,
        projectId,
        region,
        zeroDataRetention,
      },
      selected,
      credential,
      credentialId: credentialIdRef.current,
      makeDefault: { makeDefault, scope: target.scope },
    });
    if (connect.status === "incomplete") return;
    Keyboard.dismiss();
    clearFeedback();
    const { savingWithoutKey, activeModelId } = connect;
    setPending("connect");
    try {
      const saved = await rpc(
        "models/connect",
        { ...connect.input, ...analyticsClient() },
        { timeoutMs: MODEL_CONNECT_TIMEOUT_MS },
      );
      adoptSavedCredential(saved);
      credentialIdRef.current = saved.id;
      setCredentialId(saved.id);
      setHeaderRows(null);
      setApiKey("");
      let refreshGeneration = loadGeneration.current;
      try {
        if (!savingWithoutKey && (await finishSaved(activeModelId, saved.id))) return;
        const refresh = load({ modelId });
        refreshGeneration = loadGeneration.current;
        await refresh;
        if (refreshGeneration !== loadGeneration.current) return;
        publishFeedback({ notice: t`Saved.` });
      } catch (err) {
        if (refreshGeneration !== loadGeneration.current) return;
        publishFeedback({
          error: errorText(err, t`Could not load model settings`),
        });
      }
    } catch (err) {
      const message = connectionErrorText(err, t`Could not connect this provider`);
      // The compatible form saves from the header, out of sight of its message.
      if (isOpenAiCompatible) Alert.alert(message);
      publishFeedback({ error: message });
    } finally {
      setPending(null);
    }
  }

  /** A connect started from a picker continues in that slot's picker for this connection. */
  async function finishConnecting(
    connectedModelId: string,
    connectedCredentialId: string,
  ): Promise<boolean> {
    if (!request?.onConnected || !connectedModelId) return false;
    const next = await request.onConnected({
      provider,
      modelId: connectedModelId,
      credentialId: connectedCredentialId,
    });
    if (next) router.replace(next);
    else router.back();
    return true;
  }

  /** A connection saved for another screen, by sign-in or key, continues there. */
  async function finishSaved(
    connectedModelId: string,
    connectedCredentialId: string,
  ): Promise<boolean> {
    if (!request?.onSaved) return finishConnecting(connectedModelId, connectedCredentialId);
    if (modelConnectionRequest(requestId) !== request) return true;
    request.onSaved(connectedCredentialId);
    router.back();
    return true;
  }

  const feedback = error ? (
    <>
      <Text style={styles.error}>{error}</Text>
      {me?.starterCredits && target.scope === "account" && makeDefault && !credentialId && !busy ? (
        <StarterCreditRecoveryButton />
      ) : null}
    </>
  ) : savedNotice ? (
    <Text style={styles.secondary}>{savedNotice}</Text>
  ) : null;

  function toggleAdvanced() {
    setShowAdvanced((visible) => !visible);
  }

  const savedHeaderEndpointMatches = savedCompatibleEndpointMatches(baseUrl, credential?.baseUrl);
  const visibleHeaderRows =
    headerRows ??
    (savedHeaderEndpointMatches ? (credential?.headerNames ?? []) : []).map((name) => ({
      name,
      value: "",
    }));
  function changeHeaderRows(rows: ModelHeaderRow[]) {
    setHeaderRows(rows);
    resetOpenAiCompatibleProbe();
    clearFeedback();
  }

  const serverCredentialsNote = (
    <Text style={styles.secondary}>
      {t`Uses this server's own ${ph({ source: me?.hostCredentialSource ?? "" })} credentials to access ${ph({ provider: selected?.providerName ?? provider })}.`}
    </Text>
  );

  const compatKeySection =
    isOpenAiCompatible && acceptsKey ? (
      <View style={styles.keySection}>
        {compatibleKeyRequired ? (
          <Text style={styles.sectionTitle}>{t`API key`}</Text>
        ) : (
          <DisclosureRow
            label={t`API key`}
            expanded={showApiKey}
            onPress={() => setShowApiKey((visible) => !visible)}
          />
        )}
        {showApiKey || compatibleKeyRequired ? (
          <TextInput
            accessibilityLabel={t`API key`}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            editable={!busy}
            importantForAutofill="no"
            onChangeText={updateApiKey}
            placeholder={
              credential?.hasKey
                ? t`Paste a replacement key`
                : compatibleKeyRequired
                  ? undefined
                  : t`Optional`
            }
            placeholderTextColor={native.tertiaryLabel}
            secureTextEntry
            style={styles.keyInput}
            textContentType="none"
            value={apiKey}
          />
        ) : null}
        {compatibleKeyRequired || (showApiKey && apiKey.trim()) ? (
          <Text style={styles.secondary}>{modelApiKeyAdvice()}</Text>
        ) : null}
      </View>
    ) : null;

  const compatConfig = isOpenAiCompatible ? (
    <CompatibleEndpointForm
      busy={busy}
      probing={probing}
      baseUrl={baseUrl}
      onChangeBaseUrl={updateBaseUrl}
      hasPreset={Boolean(endpointPreset)}
      apiProtocol={apiProtocol}
      onChangeProtocol={updateApiProtocol}
      probeError={probeError}
      onRetryProbe={discoverModels}
      keyField={compatKeySection}
      showModelPicker={showModelPicker}
      onToggleModelPicker={() => setShowModelPicker((visible) => !visible)}
      showConnectionOptions={!endpointPreset || Boolean(credential)}
      search={search}
      compatibleRows={compatibleRows}
      modelId={modelId}
      onSelectModel={setModelId}
      enabledModelIds={enabledModelIds}
      setEnabledModelIds={setEnabledModelIds}
      probeLabels={menuLabels}
      probeModels={probeModels}
      showAdvanced={showAdvanced}
      onToggleAdvanced={toggleAdvanced}
      headerRows={visibleHeaderRows}
      onChangeHeaderRows={changeHeaderRows}
      savedHeaderPlaceholder={(row) =>
        savedHeaderEndpointMatches && (credential?.headerNames?.includes(row.name) ?? false)
      }
    />
  ) : null;

  const signInHost = oauth?.mode === "auth-url" ? new URL(oauth.verificationUri).hostname : "";
  const deviceCodeInstructions = t`In your browser, sign in and paste this code when asked. Then return to Rakazo.`;
  const catalogConnectionControls =
    !isOpenAiCompatible && selected ? (
      <>
        {subscriptionSignIn &&
        signInSetup &&
        (oauth || credential?.authKind !== "oauth" || credential.reconnectRequired) ? (
          <SettingsGroup>
            <SettingsRow
              accessibilityRole="link"
              title={`1. ${signInSetup.label}`}
              detail={signInSetup.note}
              trailing={
                <NativeSymbol
                  ios="arrow.up.right"
                  android="open-outline"
                  size={16}
                  color={native.secondaryLabel}
                />
              }
              onPress={() => void openSignInSetup(signInSetup.url)}
            />
          </SettingsGroup>
        ) : null}
        {subscriptionSignIn ? (
          oauth ? (
            <View style={styles.oauthCard}>
              {oauth.mode === "auth-url" ? (
                <>
                  <Text style={styles.secondary}>
                    {t`Sign in at ${ph({ host: signInHost })}, then paste the code it shows you here.`}
                  </Text>
                  <NativeActionButton
                    fill
                    label={t`Open ${ph({ host: signInHost })}`}
                    onPress={() => void openSignInPage(oauth)}
                    style={{ marginTop: 12 }}
                  />
                  <TextInput
                    accessibilityLabel={t`Code from ${ph({ host: signInHost })}`}
                    placeholder={t`Paste code`}
                    placeholderTextColor={native.tertiaryLabel}
                    value={pasteCode}
                    onChangeText={setPasteCode}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={[styles.keyInput, styles.nestedInput]}
                  />
                  <NativeActionButton
                    disabled={!pasteCode.trim()}
                    fill
                    label={t`Submit`}
                    onPress={() => void submitOAuthCode()}
                    prominence="secondary"
                    style={{ marginTop: 12 }}
                  />
                </>
              ) : (
                <>
                  <Text style={styles.secondary}>
                    {signInSetup ? `2. ${deviceCodeInstructions}` : deviceCodeInstructions}
                  </Text>
                  <Text style={styles.code}>{oauth.userCode}</Text>
                  <NativeActionButton
                    fill
                    label={pageOpen ? t`Copy code` : t`Copy code and open`}
                    onPress={() => void openSignInPage(oauth)}
                    style={{ marginTop: 12 }}
                  />
                  <Text style={styles.secondary}>
                    {t`Waiting for you to sign in. The code expires in about ${ph({ minutes: Math.ceil(oauth.expiresInSeconds / 60) })} minutes.`}
                  </Text>
                </>
              )}
              <NativeActionButton
                fill
                label={oauth.mode === "device-code" ? t`Get a new code` : t`Start over`}
                onPress={() => {
                  cancelOAuth("replaced");
                  void startSubscriptionSignIn();
                }}
                prominence="secondary"
                style={{ marginTop: 12 }}
              />
            </View>
          ) : credential?.authKind !== "oauth" || credential.reconnectRequired ? (
            <NativeActionButton
              disabled={busy}
              fill
              label={
                oauthPending
                  ? t`Starting…`
                  : credential?.authKind === "oauth"
                    ? t`Sign in again`
                    : signInSetup
                      ? t`2. Get a sign-in code`
                      : (selected.oauthLabel ?? t`Sign in`)
              }
              onPress={() => void startSubscriptionSignIn()}
              prominence={signInSetup ? "primary" : "secondary"}
              style={{ marginTop: 12 }}
            />
          ) : null
        ) : null}
        {acceptsKey || needsRouting ? (
          <View style={styles.keySection}>
            {needsRouting ? (
              <>
                <Text style={styles.sectionTitle}>
                  {needsProject ? t`Project ID` : t`Account ID`}
                </Text>
                <TextInput
                  accessibilityLabel={needsProject ? t`Project ID` : t`Account ID`}
                  autoCapitalize="none"
                  autoCorrect={false}
                  autoComplete="off"
                  editable={!busy}
                  onChangeText={(value) => {
                    (needsProject ? setProjectId : setAccountId)(value);
                    clearFeedback();
                  }}
                  style={styles.keyInput}
                  value={needsProject ? projectId : accountId}
                />
                {needsGateway || needsProject ? (
                  <>
                    <Text style={styles.sectionTitle}>
                      {needsProject ? t`Region` : t`Gateway ID`}
                    </Text>
                    <TextInput
                      accessibilityLabel={needsProject ? t`Region` : t`Gateway ID`}
                      autoCapitalize="none"
                      autoCorrect={false}
                      autoComplete="off"
                      editable={!busy}
                      onChangeText={(value) => {
                        (needsProject ? setRegion : setGatewayId)(value);
                        clearFeedback();
                      }}
                      style={styles.keyInput}
                      value={needsProject ? region : gatewayId}
                    />
                  </>
                ) : null}
              </>
            ) : null}
            {acceptsKey ? (
              <>
                <Text style={styles.sectionTitle}>
                  {!credential && subscriptionSignIn ? t`Or connect an API key` : t`API key`}
                </Text>
                <TextInput
                  accessibilityLabel={t`API key`}
                  autoCapitalize="none"
                  autoCorrect={false}
                  autoComplete="off"
                  editable={!busy}
                  importantForAutofill="no"
                  onChangeText={updateApiKey}
                  placeholder={
                    credential?.hasKey
                      ? t`Paste a replacement key`
                      : (selected?.keyPlaceholder ?? t`sk-…`)
                  }
                  placeholderTextColor={native.tertiaryLabel}
                  secureTextEntry
                  style={styles.keyInput}
                  textContentType="none"
                  value={apiKey}
                />
                {!subscriptionSignIn || apiKey.trim() ? (
                  <Text style={styles.secondary}>{modelApiKeyAdvice()}</Text>
                ) : null}
              </>
            ) : null}
            {!credential && acceptsKey && modelsForProvider.length ? (
              <SettingsGroup>
                <MenuPicker
                  label={t`Model`}
                  choices={modelsForProvider.map(({ id, label }) => ({ key: id, label }))}
                  value={modelId}
                  onChange={selectModel}
                  disabled={busy}
                />
              </SettingsGroup>
            ) : null}
            {selected.dataRetentionControl ? (
              <SettingsGroup>
                <SettingsSwitch
                  label={t`Zero data retention`}
                  value={zeroDataRetention}
                  disabled={busy}
                  onChange={(value) => {
                    setZeroDataRetention(value);
                    clearFeedback();
                  }}
                />
              </SettingsGroup>
            ) : null}

            <NativeActionButton
              disabled={
                busy ||
                !routingReady ||
                (gatewayOnlySave ? !gatewayDirty : apiKey.trim().length < 8)
              }
              label={
                pending === "connect"
                  ? t`Saving…`
                  : gatewayOnlySave
                    ? t`Save`
                    : credential
                      ? t`Replace API key`
                      : t`Connect API key`
              }
              onPress={() => void connectKey()}
              prominence={credential ? "secondary" : "primary"}
              style={{ marginTop: 12 }}
            />
          </View>
        ) : null}
        {isCli ? (
          <CliConnectionSection
            provider={provider}
            signInCommand={selected.cliSetup?.signInCommand}
            modelId={modelId}
            hasCredential={Boolean(credential)}
            busy={busy}
            saving={pending === "connect"}
            onModelsLoaded={onCliModelsLoaded}
            onSelectModel={selectModel}
            onConnect={() => void connectKey()}
          />
        ) : null}
        {selected.auth === "oauth" && !subscriptionSignIn ? (
          <Text style={styles.secondary}>
            {t`This subscription sign-in is not available in Rakazo yet. Use a deployment credential or choose another provider.`}
          </Text>
        ) : null}
      </>
    ) : null;

  const disconnectButton = credential ? (
    <View style={styles.statusRow}>
      <NativeActionButton
        disabled={busy}
        fill={false}
        label={pending === "disconnect" ? t`Disconnecting…` : t`Disconnect`}
        onPress={() => {
          void confirmModelDisconnect(
            selectedProviderLabel,
            credential,
            () => void disconnectCredential(),
          );
        }}
        prominence="destructive"
        variant="text"
      />
    </View>
  ) : null;
  const modelList = credential ? (
    <ConnectionModelList
      models={connectionModels(credential, catalog)}
      onOpen={(id) =>
        router.push({
          pathname: "/model-settings",
          params: {
            credentialId: credential.id,
            modelId: id,
            ...(target.scope === "space" ? { spaceId: target.spaceId } : {}),
          },
        })
      }
    />
  ) : null;

  if (loading && catalog.length === 0) {
    return (
      <SafeAreaView edges={["bottom"]} style={[styles.screen, styles.centered]}>
        <ActivityIndicator color={native.secondaryLabel} />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView edges={["bottom"]} style={styles.screen}>
      <ScrollView
        style={sideInsets}
        contentContainerStyle={styles.content}
        contentInsetAdjustmentBehavior="automatic"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
      >
        {selected ? (
          isOpenAiCompatible ? (
            <>
              {compatConfig}
              {feedback}
            </>
          ) : credential ? (
            <>
              {provider === me?.hostCredentialProvider ? serverCredentialsNote : null}
              {credential.canRefreshModels ? (
                <NativeActionButton
                  label={checkingModels ? t`Checking…` : t`Refresh models`}
                  disabled={busy || checkingModels}
                  onPress={() => {
                    clearFeedback();
                    refreshModels.run(credential.id);
                  }}
                  prominence="secondary"
                />
              ) : null}
              {catalogConnectionControls}
              {feedback}
            </>
          ) : provider === me?.hostCredentialProvider ? (
            <>
              {serverCredentialsNote}
              <DisclosureRow
                label={t`Use your own key`}
                expanded={ownKeyProvider === provider}
                onPress={() =>
                  setOwnKeyProvider((current) => (current === provider ? null : provider))
                }
              />
              {ownKeyProvider === provider ? (
                <>
                  {catalogConnectionControls}
                  {feedback}
                </>
              ) : null}
            </>
          ) : (
            <>
              {catalogConnectionControls}
              {feedback}
            </>
          )
        ) : (
          feedback
        )}
        {selected ? modelList : null}
        {disconnectButton}
      </ScrollView>
    </SafeAreaView>
  );
}
