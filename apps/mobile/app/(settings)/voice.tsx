import { useLingui } from "@lingui/react/macro";
import type {
  VoiceCatalogEntry,
  VoiceCredential,
  VoiceDraftField,
  VoiceInfo,
  VoiceModelInfo,
  VoiceStatus,
} from "@rakazo/contracts";
import {
  DEFAULT_COMPATIBLE_STT_MODEL,
  DEFAULT_COMPATIBLE_TTS_MODEL,
  INCLUDED_VOICE,
  MAX_TRANSCRIPTION_VOCABULARY_LENGTH,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  remainingVoiceDraftEdits,
  savedVoiceTranscriptionVocabulary,
  selectVoiceProvider,
  voiceConnectionForm,
  voiceConnectionInput,
  voiceProviderSelection,
  voiceUsesServerEndpoint,
} from "@rakazo/contracts";
import { fetchFresh, writeSaved } from "@rakazo/core/query";
import { includedVoiceOption } from "@rakazo/i18n/voice";
import { bestEffort } from "@rakazo/logging/best-effort";
import { isCancelledError } from "@tanstack/react-query";
import { useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, TextInput, View } from "react-native";
import { DisclosureRow } from "../../components/models/model-connection-fields";
import { VoiceModelConnectionActions } from "../../components/models/voice-model-connection-actions";
import { NativeActionButton } from "../../components/native/native-action-button";
import { SettingsGroup, SettingsSwitch } from "../../components/settings/settings-group";
import { SettingsScreen } from "../../components/settings/settings-screen";
import { LoadFailure } from "../../components/ui/load-failure";
import { LoadingIndicator } from "../../components/ui/loading-indicator";
import { MenuPicker } from "../../components/ui/menu-picker";
import { errorText } from "../../lib/api/user-error";
import {
  loadCallAutoLanguage,
  saveCallAutoLanguage,
} from "../../lib/calls/call-language-preference";
import {
  loadCallGreetingEnabled,
  loadCallSoundsEnabled,
  loadWaitSoundEnabled,
  playCallCue,
  saveCallGreetingEnabled,
  saveCallSoundsEnabled,
  saveWaitSoundEnabled,
} from "../../lib/calls/call-sounds";
import { native, useThemedStyles } from "../../lib/native/native";
import { queryClient, rpcQuery } from "../../lib/query/query";
import type { SettingsTarget } from "../../lib/query/settings-target";
import { settingsRpc, settingsTarget } from "../../lib/query/settings-target";
import { loadDeviceVoiceEnabled, saveDeviceVoiceEnabled } from "../../lib/voice/device-voice";
import { VoiceIdLookupSection } from "../../lib/voice/VoiceIdLookupSection";
import { speakText } from "../../lib/voice/voice";
import { createVoiceStyles } from "../../lib/voice/voice-settings-styles";

const DEVICE_CHOICE = "device";

/** A Space's override is read from that Space even when another one is selected. */
const targetSpace = (target: SettingsTarget) =>
  target.scope === "space" ? target.spaceId : undefined;
const voiceReads = (target: SettingsTarget) => {
  const input = { scope: target.scope };
  const spaceId = targetSpace(target);
  return {
    catalog: rpcQuery("voice/catalog", undefined, spaceId),
    credentials: rpcQuery("voice/credentials", input, spaceId),
    status: rpcQuery("voice/status", input, spaceId),
  };
};
const voicesRead = (target: SettingsTarget, provider: string) =>
  rpcQuery("voice/voices", { provider, scope: target.scope }, targetSpace(target));
const modelsRead = (target: SettingsTarget, provider: string) =>
  rpcQuery("voice/models", { provider, scope: target.scope }, targetSpace(target));

/** What this screen showed last in this space, so a revisit paints it before refreshing. */
function cachedVoiceSettings(target: SettingsTarget) {
  const reads = voiceReads(target);
  const catalog = queryClient.getQueryData(reads.catalog.queryKey);
  const credentials = queryClient.getQueryData(reads.credentials.queryKey);
  const status = queryClient.getQueryData(reads.status.queryKey);
  if (!catalog || !credentials || !status) return null;
  const provider = selectVoiceProvider(catalog, status, credentials);
  const credential = credentials.find((entry) => entry.provider === provider);
  const voices = credential ? queryClient.getQueryData(voicesRead(target, provider).queryKey) : [];
  return { catalog, credentials, status, provider, credential, voices: voices ?? [] };
}

/**
 * The voice that reads replies out loud. Opened with a Space, it edits that Space's override;
 * this device's voice and sounds stay with the device, so only the account's screen shows them.
 */
export default function VoiceSettings() {
  const params = useLocalSearchParams<{ spaceId?: string }>();
  const target = useMemo(() => settingsTarget(params.spaceId), [params.spaceId]);
  const rpc = useMemo(() => settingsRpc(target), [target]);
  const scope = target.scope;
  const deviceSettings = scope === "account";
  const styles = useThemedStyles(createVoiceStyles);
  const { t } = useLingui();
  const [cached] = useState(() => cachedVoiceSettings(target));
  const [catalog, setCatalog] = useState<VoiceCatalogEntry[]>(cached?.catalog ?? []);
  const [credentials, setCredentials] = useState<VoiceCredential[]>(cached?.credentials ?? []);
  const [status, setStatus] = useState<VoiceStatus | null>(cached?.status ?? null);
  const [voices, setVoices] = useState<VoiceInfo[]>(cached?.voices ?? []);
  const [modelList, setModelList] = useState<{ provider: string; models: VoiceModelInfo[] }>({
    provider: "",
    models: [],
  });
  const [provider, setProvider] = useState(cached?.provider ?? "");
  const [apiKey, setApiKey] = useState("");
  const [voiceId, setVoiceId] = useState(cached?.credential?.voiceId ?? "");
  const [resolvedVoices, setResolvedVoices] = useState<Record<string, VoiceInfo>>({});
  const [speechModel, setSpeechModel] = useState(cached?.credential?.speechModel ?? "");
  const [baseUrl, setBaseUrl] = useState(cached?.credential?.endpoint ?? "");
  const [ttsModel, setTtsModel] = useState(cached?.credential?.ttsModel ?? "");
  const [transcriptionVocabulary, setTranscriptionVocabulary] = useState<string>();
  const [sttModel, setSttModel] = useState(cached?.credential?.sttModel ?? "");
  const [sttBaseUrl, setSttBaseUrl] = useState(cached?.credential?.sttEndpoint ?? "");
  const [sttApiKey, setSttApiKey] = useState("");
  // The provider whose API key form is unfolded below its model connection choices.
  const [keyFormProvider, setKeyFormProvider] = useState<string | null>(null);
  // The connection fields as last rendered, read when a connect finishes.
  const draft = {
    speechModel,
    baseUrl,
    ttsModel,
    sttModel,
    transcriptionVocabulary,
    sttBaseUrl,
    apiKey,
    sttApiKey,
  };
  const connection = useRef(draft);
  connection.current = draft;
  // Fields typed into since the last load; an opening refresh keeps them only while their
  // provider stays selected.
  const edited = useRef(new Set<VoiceDraftField>());
  // The provider chosen last, ahead of the render that shows it, so a field still showing the
  // previous provider cannot type into the next one.
  const selectedProvider = useRef(provider);
  // Every load and action bumps this, so an older refresh never lands over a newer choice.
  const loadRevision = useRef(0);
  const speechModelSave = useRef<string | null>(null);
  const [deviceVoice, setDeviceVoice] = useState(false);
  const [phoneSaveFailed, setPhoneSaveFailed] = useState(false);
  const [setupProvider, setSetupProvider] = useState<string | null>(null);
  const showingDevice = deviceVoice && setupProvider !== provider;
  const [deviceVoiceReady, setDeviceVoiceReady] = useState(!deviceSettings);
  const [callSounds, setCallSounds] = useState<boolean | null>(null);
  const [waitSound, setWaitSound] = useState<boolean | null>(null);
  const [callGreeting, setCallGreeting] = useState<boolean | null>(null);
  const [autoLanguage, setAutoLanguage] = useState<boolean | null>(null);
  // Prevent stale reads from overwriting a saved preference.
  const callPrefsRevision = useRef(0);
  const callPrefSaving = useRef(false);
  // Only the first visit waits; a revisit paints what it saw last and refreshes behind it.
  const [loading, setLoading] = useState(!cached);
  const [pending, setPending] = useState<
    "connect" | "disconnect" | "voice" | "speech" | "test" | "device-voice" | null
  >(null);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const deviceVoiceRevision = useRef(0);
  const deviceVoiceSaveInFlight = useRef(false);

  /**
   * Opening keeps fields typed into meanwhile and may share a read already in flight; after a
   * change, fields take the server's value from a read sent afterwards, except those `keepForm`
   * keeps because they were typed into meanwhile.
   */
  const load = useCallback(
    async (nextProvider?: string, { keepForm = false, reuse = false } = {}) => {
      const revision = ++loadRevision.current;
      if (!keepForm) edited.current.clear();
      const reads = voiceReads(target);
      const fresh = { reuse };
      const [nextCatalog, nextCredentials, nextStatus] = await Promise.all([
        fetchFresh(queryClient, reads.catalog, fresh),
        fetchFresh(queryClient, reads.credentials, fresh),
        fetchFresh(queryClient, reads.status, fresh),
      ]);
      if (revision !== loadRevision.current) return;
      setLoadError(null);
      const selected = selectVoiceProvider(nextCatalog, nextStatus, nextCredentials, nextProvider);
      if (selected !== selectedProvider.current) {
        edited.current.clear();
        setApiKey("");
        setSttApiKey("");
      }
      setCatalog(nextCatalog);
      setCredentials(nextCredentials);
      setStatus(nextStatus);
      selectedProvider.current = selected;
      setProvider(selected);
      const cred = nextCredentials.find((entry) => entry.provider === selected);
      const fields: [VoiceDraftField, (value: string) => void, string | undefined][] = [
        ["voiceId", setVoiceId, cred?.voiceId],
        ["speechModel", setSpeechModel, cred?.speechModel],
        ["baseUrl", setBaseUrl, cred?.endpoint],
        ["ttsModel", setTtsModel, cred?.ttsModel],
        ["sttModel", setSttModel, cred?.sttModel],
        ["sttBaseUrl", setSttBaseUrl, cred?.sttEndpoint],
      ];
      for (const [field, set, value] of fields) if (!edited.current.has(field)) set(value ?? "");
      if (!edited.current.has("transcriptionVocabulary")) setTranscriptionVocabulary(undefined);
      if (cred) {
        const nextVoices = await fetchFresh(queryClient, voicesRead(target, selected), fresh);
        if (revision === loadRevision.current) setVoices(nextVoices);
      } else {
        setVoices([]);
      }
    },
    [target],
  );

  const edit = (field: VoiceDraftField, set: (value: string) => void) => (value: string) => {
    if (provider !== selectedProvider.current) return;
    edited.current.add(field);
    set(value);
  };

  const open = useCallback(() => {
    void load(undefined, { keepForm: true, reuse: true })
      .catch((err: unknown) => {
        // A newer read replaced this one and reports for both.
        if (!isCancelledError(err)) setLoadError(errorText(err, t`Could not load voice settings`));
      })
      .finally(() => setLoading(false));
  }, [load, t]);

  useFocusEffect(
    useCallback(() => {
      open();
      setSetupProvider(null);
      if (!deviceSettings) return;
      const revision = ++deviceVoiceRevision.current;
      void loadDeviceVoiceEnabled()
        .then((value) => {
          if (deviceVoiceSaveInFlight.current) return;
          if (deviceVoiceRevision.current !== revision) return;
          setDeviceVoice(value);
          setDeviceVoiceReady(true);
        })
        .catch((err: unknown) => {
          if (deviceVoiceSaveInFlight.current) return;
          if (deviceVoiceRevision.current !== revision) return;
          setDeviceVoiceReady(true);
          setError(errorText(err, t`Could not load voice settings`));
        });
      const callRevision = callPrefsRevision.current;
      void Promise.allSettled([
        loadCallSoundsEnabled(),
        loadWaitSoundEnabled(),
        loadCallGreetingEnabled(),
        loadCallAutoLanguage(),
      ]).then(([calls, waiting, greeting, language]) => {
        if (callPrefSaving.current || callPrefsRevision.current !== callRevision) return;
        setCallSounds(calls.status === "fulfilled" ? calls.value : null);
        setWaitSound(waiting.status === "fulfilled" ? waiting.value : null);
        setCallGreeting(greeting.status === "fulfilled" ? greeting.value : null);
        setAutoLanguage(language.status === "fulfilled" ? language.value : null);
        const failed = [calls, waiting, greeting, language].find(
          (result) => result.status === "rejected",
        );
        if (failed?.status === "rejected") {
          setError(errorText(failed.reason, t`Could not load voice settings`));
        }
      });
    }, [deviceSettings, open, t]),
  );

  /** One call preference save at a time; a failed save rolls back only that switch. */
  async function saveCallPref(
    next: boolean,
    show: (value: boolean) => void,
    save: (value: boolean) => Promise<void>,
  ): Promise<boolean> {
    if (callPrefSaving.current) return false;
    callPrefSaving.current = true;
    callPrefsRevision.current += 1;
    show(next);
    try {
      await save(next);
      return true;
    } catch {
      show(!next);
      setError(t`Could not save that preference`);
      return false;
    } finally {
      callPrefSaving.current = false;
      callPrefsRevision.current += 1;
    }
  }

  async function toggleWaitSound(next: boolean) {
    if (waitSound === null) return;
    await saveCallPref(next, setWaitSound, saveWaitSoundEnabled);
  }

  async function toggleCallGreeting(next: boolean) {
    if (callGreeting === null) return;
    await saveCallPref(next, setCallGreeting, saveCallGreetingEnabled);
  }

  async function toggleCallSounds(next: boolean) {
    if (callSounds === null) return;
    const saved = await saveCallPref(next, setCallSounds, saveCallSoundsEnabled);
    // The preview is a courtesy: if it cannot play, the saved choice still stands.
    if (saved && next) await playCallCue("start").catch(() => undefined);
  }

  async function saveDeviceVoice(next: boolean): Promise<boolean> {
    deviceVoiceSaveInFlight.current = true;
    deviceVoiceRevision.current++;
    try {
      await saveDeviceVoiceEnabled(next);
      setDeviceVoice(next);
      setPhoneSaveFailed(false);
      return true;
    } catch (err) {
      setSetupProvider(null);
      setError(errorText(err, t`Could not save that preference`));
      return false;
    } finally {
      deviceVoiceSaveInFlight.current = false;
      deviceVoiceRevision.current++;
    }
  }

  async function applyAccountVoice() {
    if (!(await saveDeviceVoice(false))) setPhoneSaveFailed(true);
  }

  async function chooseDeviceVoice(on: boolean) {
    if (pending !== null || !deviceVoiceReady) return;
    setPending("device-voice");
    setError(null);
    if (status) setLoadError(null);
    try {
      if (on) {
        if (await saveDeviceVoice(true)) setSetupProvider(null);
      } else if (await saveDeviceVoice(false)) {
        setSetupProvider(null);
        if (setupProvider) open();
      }
    } finally {
      setPending(null);
    }
  }

  const transcriptionOnly = status?.included === "active" && !status.ready;

  async function chooseProvider(nextProvider: string) {
    if (nextProvider === INCLUDED_VOICE && transcriptionOnly) return;
    if (pending !== null || !deviceVoiceReady) return;
    loadRevision.current++;
    setPending("voice");
    setError(null);
    if (status) setLoadError(null);
    try {
      const cred = credentials.find((entry) => entry.provider === nextProvider);
      const browsing = nextProvider !== INCLUDED_VOICE && !cred?.voiceId;
      const selection = voiceProviderSelection(nextProvider, status, cred, scope);
      if (selection) {
        try {
          const saved = await rpc("voice/setVoice", selection);
          setStatus(saved);
          await writeSaved(queryClient, voiceReads(target).status.queryKey, () => saved);
        } catch (err) {
          setError(errorText(err, t`Could not save that voice`));
          return;
        }
        if (deviceSettings) await applyAccountVoice();
      } else if (deviceSettings && !browsing && !(await saveDeviceVoice(false))) return;
      setSetupProvider(browsing ? nextProvider : null);
      selectedProvider.current = nextProvider;
      setProvider(nextProvider);
      setApiKey("");
      setSttApiKey("");
      setVoiceId(cred?.voiceId ?? "");
      setSpeechModel(cred?.speechModel ?? "");
      setVoices([]);
      await load(nextProvider);
    } catch (err) {
      setError(errorText(err, t`Could not load voice settings`));
    } finally {
      setPending(null);
    }
  }

  const selected = catalog.find((entry) => entry.id === provider);
  const credential = credentials.find((entry) => entry.provider === provider);
  const hiddenSelfHosted =
    !catalog.some((entry) => entry.id === OPENAI_COMPATIBLE_PROVIDER_ID) &&
    credentials.some((entry) => entry.provider === OPENAI_COMPATIBLE_PROVIDER_ID);

  const selfHosted = voiceUsesServerEndpoint(selected);
  const listsSpeechModels = Boolean(selected?.speechModels && credential);
  const speechModelChoices = modelList.provider === provider ? modelList.models : [];
  const defaultSpeechModelLabel = selected?.defaultSpeechModel
    ? (speechModelChoices.find((model) => model.id === selected.defaultSpeechModel)?.label ??
      selected.defaultSpeechModel)
    : null;
  const voiceChoices = useMemo(() => {
    if (!voiceId || voices.some((voice) => voice.id === voiceId)) return voices;
    const resolved = resolvedVoices[`${provider}:${voiceId}`];
    return [resolved ?? { id: voiceId, label: voiceId }, ...voices];
  }, [voices, voiceId, resolvedVoices, provider]);
  useEffect(() => {
    if (!listsSpeechModels || !provider) return;
    let current = true;
    fetchFresh(queryClient, modelsRead(target, provider), { reuse: true }).then(
      (models) => {
        if (current) setModelList({ provider, models });
      },
      // Without the list the field stays a text box.
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [listsSpeechModels, provider, target]);
  const keyless = Boolean(selected?.keyless);
  const managesConnection = deviceSettings || !credential;
  const { linked, canConnect, modelConnections, modelSignIn, modelSignInProvider } =
    voiceConnectionForm({
      entry: selected && { ...selected, serverEndpoint: selfHosted },
      credential,
      apiKey,
      baseUrl,
    });
  const offersModelConnection = modelConnections.length > 0 || Boolean(modelSignIn);
  const showKeyForm = credential?.hasKey || !offersModelConnection || keyFormProvider === provider;

  /**
   * The sign-in already saved the model connection; when voice cannot connect through it, read
   * the catalog again so it shows as a connection to use instead of another sign-in.
   */
  async function connectSignedIn(credentialId: string) {
    if (await connect(credentialId)) return;
    await bestEffort("refresh voice after model sign-in", load(selected?.id, { keepForm: true }));
  }

  /** Connects with the typed key, or through one of the account's model connections. */
  async function connect(modelCredentialId?: string): Promise<boolean> {
    if (!selected || !(modelCredentialId || canConnect)) return false;
    // What this connect carries; anything typed after this point was not saved.
    const sentApiKey = modelCredentialId ? "" : apiKey;
    const sentSttApiKey = sttApiKey;
    const sent = draft;
    setPending("connect");
    setError(null);
    if (status) setLoadError(null);
    try {
      const connected = await rpc("voice/connect", {
        scope,
        ...voiceConnectionInput(selected, draft, edited.current, voiceId, modelCredentialId),
      });
      // The mutation has succeeded even if the following read cannot reach the server.
      loadRevision.current++;
      const merge = (current: VoiceCredential[] = []) =>
        current.some((entry) => entry.provider === connected.provider)
          ? current.map((entry) => (entry.provider === connected.provider ? connected : entry))
          : [...current, connected];
      const savedStatus: VoiceStatus = {
        configured: true,
        ready: Boolean(connected.voiceId),
        transcribe: Boolean(selected.transcribe),
        provider: connected.provider,
        voiceId: connected.voiceId ?? "",
      };
      setStatus(savedStatus);
      // A replacement server or model can have a different set of voices.
      setVoices([]);
      setCredentials(merge);
      setVoiceId(connected.voiceId ?? "");
      edited.current.delete("voiceId");
      await Promise.all([
        writeSaved(queryClient, voiceReads(target).credentials.queryKey, merge),
        writeSaved(queryClient, voiceReads(target).status.queryKey, () => savedStatus),
        writeSaved(queryClient, voicesRead(target, connected.provider).queryKey, () => []),
      ]);
      if (deviceSettings && connected.voiceId) await applyAccountVoice();
      // A key typed while the connect ran was not saved; keep it for the next try.
      setApiKey((current) => (current === sentApiKey ? "" : current));
      setSttApiKey((current) => (current === sentSttApiKey ? "" : current));
      edited.current = remainingVoiceDraftEdits(edited.current, sent, connection.current);
      await load(selected.id, { keepForm: true }).catch((err: unknown) =>
        setError(errorText(err, t`Could not load voice settings`)),
      );
      return true;
    } catch (err) {
      setError(errorText(err, t`Could not connect`));
      return false;
    } finally {
      setPending(null);
    }
  }

  async function disconnect(providerId = credential?.provider) {
    if (!providerId) return;
    setPending("disconnect");
    setError(null);
    if (status) setLoadError(null);
    try {
      try {
        await rpc("voice/disconnect", { provider: providerId });
      } catch (err) {
        setError(errorText(err, t`Could not disconnect`));
        return;
      }
      setApiKey("");
      setSttApiKey("");
      const drop = (current: VoiceCredential[] = []) =>
        current.filter((entry) => entry.provider !== providerId);
      loadRevision.current += 1;
      setCredentials(drop);
      if (providerId === selectedProvider.current) {
        setVoices([]);
        setVoiceId("");
      }
      await writeSaved(queryClient, voiceReads(target).credentials.queryKey, drop);
      await load(providerId).catch((err: unknown) => {
        if (!isCancelledError(err)) setError(errorText(err, t`Could not load voice settings`));
      });
    } finally {
      setPending(null);
    }
  }

  async function saveSpeechModel(value = speechModel) {
    if (!credential || !selected?.speechModel || pending !== null) return;
    const next = value.trim();
    if (next === (credential.speechModel ?? "")) return;
    if (speechModelSave.current === next) return;
    speechModelSave.current = next;
    setPending("speech");
    setError(null);
    if (status) setLoadError(null);
    try {
      const saved = await rpc("voice/setSpeechModel", {
        provider: selected.id,
        scope,
        speechModel: next,
      });
      const merge = (current: VoiceCredential[] = []) =>
        current.map((entry) => (entry.id === saved.id ? { ...entry, ...saved } : entry));
      // A read still out started before this save, so it must not land; read again after it.
      loadRevision.current++;
      edited.current.delete("speechModel");
      setSpeechModel(saved.speechModel ?? "");
      // The server moved the voice to one the new model has.
      if (!edited.current.has("voiceId")) setVoiceId(saved.voiceId ?? "");
      setCredentials(merge);
      await writeSaved(queryClient, voiceReads(target).credentials.queryKey, merge);
      void load(selected.id, { keepForm: true, reuse: !selected.speechModels }).catch(
        () => undefined,
      );
    } catch (err) {
      setError(errorText(err, t`Could not save that speech model`));
    } finally {
      speechModelSave.current = null;
      setPending(null);
    }
  }

  async function chooseVoice(nextVoiceId: string): Promise<boolean> {
    if (pending !== null) return false;
    loadRevision.current++;
    setVoiceId(nextVoiceId);
    setPending("voice");
    setError(null);
    if (status) setLoadError(null);
    try {
      const saved = await rpc("voice/setVoice", {
        voiceId: nextVoiceId,
        provider: selected?.id,
        scope,
      });
      setStatus(saved);
      edited.current.delete("voiceId");
      // A cached revisit initializes the picker from credentials, not status.
      const merge = (current: VoiceCredential[] = []) =>
        current.map((entry) =>
          entry.provider === saved.provider ? { ...entry, voiceId: saved.voiceId } : entry,
        );
      setCredentials(merge);
      await Promise.all([
        writeSaved(queryClient, voiceReads(target).status.queryKey, () => saved),
        writeSaved(queryClient, voiceReads(target).credentials.queryKey, merge),
      ]);
      if (deviceSettings) await applyAccountVoice();
      await load(selected?.id, { keepForm: true }).catch((err: unknown) =>
        setError(errorText(err, t`Could not load voice settings`)),
      );
      return true;
    } catch (err) {
      setError(errorText(err, t`Could not save that voice`));
      return false;
    } finally {
      setPending(null);
    }
  }

  async function confirmLookedUpVoice(voice: VoiceInfo): Promise<boolean> {
    if (!selected) return false;
    setResolvedVoices((current) => ({ ...current, [`${selected.id}:${voice.id}`]: voice }));
    return chooseVoice(voice.id);
  }

  async function testVoice() {
    setPending("test");
    setError(null);
    if (status) setLoadError(null);
    try {
      const ready = await speakText(t`Hi, this is how I'll sound when I read replies out loud.`, {
        scope,
      });
      if (!ready) {
        throw new Error(t`Connect a voice provider first.`);
      }
    } catch (err) {
      setError(errorText(err, t`Could not play a sample`));
    } finally {
      setPending(null);
    }
  }

  const providerChoices = [
    ...includedVoiceOption(status).map(({ value, label }) => ({
      key: value,
      label,
      disabled: transcriptionOnly,
    })),
    ...catalog.map((entry) => ({ key: entry.id, label: entry.name })),
    ...(deviceSettings ? [{ key: DEVICE_CHOICE, label: t`This device` }] : []),
  ];
  const failure = error ?? loadError;
  const shownError = error ?? (status ? loadError : null);

  return (
    <SettingsScreen contentContainerStyle={styles.content}>
      {loading || !deviceVoiceReady ? <LoadingIndicator /> : null}
      {phoneSaveFailed ? (
        <LoadFailure
          message={
            deviceVoice
              ? t`Your account voice was saved. This phone still uses its own voice.`
              : t`Your account voice was saved, but this phone couldn’t save the change.`
          }
          onRetry={() => void chooseDeviceVoice(false)}
        />
      ) : failure && !status ? (
        <LoadFailure
          message={failure}
          onRetry={() => {
            setLoadError(null);
            setLoading(true);
            open();
          }}
        />
      ) : shownError ? (
        <Text style={styles.error}>{shownError}</Text>
      ) : null}
      {providerChoices.length ? (
        <View style={styles.group}>
          <MenuPicker
            label={t`Provider`}
            disabled={pending !== null || !deviceVoiceReady}
            placeholder={t`Choose a provider`}
            choices={providerChoices}
            value={showingDevice ? DEVICE_CHOICE : provider}
            onChange={(key) => {
              if (key === (showingDevice ? DEVICE_CHOICE : provider)) return;
              void (key === DEVICE_CHOICE ? chooseDeviceVoice(true) : chooseProvider(key));
            }}
          />
        </View>
      ) : null}
      {deviceVoiceReady && showingDevice ? (
        <Text style={styles.note}>
          {t`System voice quality varies by device. Connect a voice provider for better calls.`}
        </Text>
      ) : null}
      {/* Connections belong to the account, so a space never removes them. */}
      {hiddenSelfHosted && scope === "account" ? (
        <NativeActionButton
          label={t`Disconnect Self-hosted`}
          prominence="quiet"
          disabled={pending !== null}
          onPress={() => void disconnect(OPENAI_COMPATIBLE_PROVIDER_ID)}
        />
      ) : null}
      {selected && deviceVoiceReady && !showingDevice ? (
        <>
          {managesConnection && selfHosted ? (
            <TextInput
              accessibilityLabel={t`Server URL`}
              autoCapitalize="none"
              autoComplete="off"
              autoCorrect={false}
              inputMode="url"
              keyboardType="url"
              value={baseUrl}
              onChangeText={edit("baseUrl", setBaseUrl)}
              placeholder="http://192.168.1.10:8880/v1"
              placeholderTextColor={native.tertiaryLabel}
              style={styles.input}
              textContentType="URL"
            />
          ) : null}
          {managesConnection ? (
            <VoiceModelConnectionActions
              provider={selected.id}
              target={target}
              choices={modelConnections}
              signInLabel={modelSignIn}
              signInProvider={modelSignInProvider}
              linked={linked}
              disabled={pending !== null}
              onChoose={connect}
              onSignedIn={connectSignedIn}
            />
          ) : null}
          {managesConnection && offersModelConnection && !linked && !credential?.hasKey ? (
            <DisclosureRow
              label={t`Or paste an API key`}
              expanded={showKeyForm}
              onPress={() =>
                setKeyFormProvider((current) => (current === provider ? null : provider))
              }
            />
          ) : null}
          {managesConnection && !keyless && !linked && showKeyForm ? (
            <TextInput
              accessibilityLabel={t`API key`}
              autoCapitalize="none"
              autoComplete="off"
              autoCorrect={false}
              importantForAutofill="no"
              value={apiKey}
              // The key belongs to this address, so a refresh must not swap it.
              onChangeText={edit("baseUrl", setApiKey)}
              placeholder={
                selfHosted
                  ? t`Optional`
                  : credential
                    ? t`Paste a replacement key`
                    : t`Paste your API key`
              }
              placeholderTextColor={native.tertiaryLabel}
              secureTextEntry
              style={styles.input}
              textContentType="none"
            />
          ) : null}
          {managesConnection && selfHosted ? (
            <>
              <Text style={styles.fieldLabel}>{t`Speech model`}</Text>
              <TextInput
                accessibilityLabel={t`Speech model`}
                autoCapitalize="none"
                autoCorrect={false}
                value={ttsModel}
                onChangeText={edit("ttsModel", setTtsModel)}
                placeholder={DEFAULT_COMPATIBLE_TTS_MODEL}
                placeholderTextColor={native.tertiaryLabel}
                style={styles.input}
              />
              <Text style={styles.fieldLabel}>{t`Transcription model`}</Text>
              <TextInput
                accessibilityLabel={t`Transcription model`}
                autoCapitalize="none"
                autoCorrect={false}
                value={sttModel}
                onChangeText={edit("sttModel", setSttModel)}
                placeholder={DEFAULT_COMPATIBLE_STT_MODEL}
                placeholderTextColor={native.tertiaryLabel}
                style={styles.input}
              />
              {selected.transcriptionVocabulary ? (
                <>
                  <Text style={styles.fieldLabel}>{t`Transcription vocabulary`}</Text>
                  <TextInput
                    accessibilityLabel={t`Transcription vocabulary`}
                    autoCapitalize="none"
                    autoCorrect={false}
                    maxLength={MAX_TRANSCRIPTION_VOCABULARY_LENGTH}
                    placeholder={t`Names and terms (optional)`}
                    placeholderTextColor={native.tertiaryLabel}
                    value={
                      transcriptionVocabulary ??
                      savedVoiceTranscriptionVocabulary(credential, baseUrl, sttBaseUrl)
                    }
                    onChangeText={edit("transcriptionVocabulary", (value) => {
                      edited.current.add("baseUrl");
                      edited.current.add("sttBaseUrl");
                      setTranscriptionVocabulary(value);
                    })}
                    style={styles.input}
                  />
                </>
              ) : null}
              <Text style={styles.fieldLabel}>{t`Transcription server URL`}</Text>
              <TextInput
                accessibilityLabel={t`Transcription server URL`}
                autoCapitalize="none"
                autoComplete="off"
                autoCorrect={false}
                inputMode="url"
                keyboardType="url"
                value={sttBaseUrl}
                onChangeText={edit("sttBaseUrl", setSttBaseUrl)}
                placeholder={baseUrl.trim() || "http://192.168.1.10:8880/v1"}
                placeholderTextColor={native.tertiaryLabel}
                style={styles.input}
                textContentType="URL"
              />
              {sttBaseUrl.trim() ? (
                <TextInput
                  accessibilityLabel={t`Transcription API key`}
                  autoCapitalize="none"
                  autoComplete="off"
                  autoCorrect={false}
                  importantForAutofill="no"
                  value={sttApiKey}
                  // The key belongs to this address, so a refresh must not swap it.
                  onChangeText={edit("sttBaseUrl", setSttApiKey)}
                  placeholder={t`Optional`}
                  placeholderTextColor={native.tertiaryLabel}
                  secureTextEntry
                  style={styles.input}
                  textContentType="none"
                />
              ) : null}
            </>
          ) : null}
          {managesConnection && !(keyless && credential) && !linked && showKeyForm ? (
            <NativeActionButton
              disabled={pending !== null || !canConnect}
              prominence={offersModelConnection ? "secondary" : "primary"}
              label={
                credential && selfHosted ? t`Reconnect` : credential ? t`Replace key` : t`Connect`
              }
              onPress={() => void connect()}
            />
          ) : null}
          {credential && scope === "account" ? (
            <NativeActionButton
              disabled={pending !== null}
              label={pending === "disconnect" ? t`Disconnecting…` : t`Disconnect`}
              onPress={() => void disconnect()}
              prominence="destructive"
            />
          ) : null}
          {credential && selected.speechModel ? (
            <>
              <Text style={styles.fieldLabel}>{t`Speech model`}</Text>
              {listsSpeechModels && speechModelChoices.length ? (
                <View style={styles.group}>
                  <MenuPicker
                    label={t`Speech model`}
                    disabled={pending !== null}
                    choices={[
                      {
                        key: "",
                        label: defaultSpeechModelLabel
                          ? t`Default (${defaultSpeechModelLabel})`
                          : t`Default`,
                      },
                      ...(speechModel &&
                      !speechModelChoices.some((model) => model.id === speechModel)
                        ? [{ key: speechModel, label: speechModel }]
                        : []),
                      ...speechModelChoices.map((model) => ({
                        key: model.id,
                        label: model.label,
                      })),
                    ]}
                    value={speechModel}
                    onChange={(key) => {
                      edit("speechModel", setSpeechModel)(key);
                      void saveSpeechModel(key);
                    }}
                  />
                </View>
              ) : (
                <TextInput
                  accessibilityLabel={t`Speech model`}
                  autoCapitalize="none"
                  autoCorrect={false}
                  editable={pending === null}
                  value={speechModel}
                  onChangeText={edit("speechModel", setSpeechModel)}
                  onBlur={() => void saveSpeechModel()}
                  onSubmitEditing={() => void saveSpeechModel()}
                  placeholder={
                    defaultSpeechModelLabel ? t`Default (${defaultSpeechModelLabel})` : t`Optional`
                  }
                  placeholderTextColor={native.tertiaryLabel}
                  style={styles.input}
                />
              )}
            </>
          ) : null}
          {voices.length || (voiceChoices.length && !selected.freeformVoice) ? (
            <View style={styles.group}>
              <MenuPicker
                label={t`Voice`}
                disabled={pending !== null}
                choices={voiceChoices.map((voice) => ({ key: voice.id, label: voice.label }))}
                value={voiceId}
                onChange={(key) => void chooseVoice(key)}
              />
            </View>
          ) : credential && selected.freeformVoice ? (
            <>
              <Text style={styles.fieldLabel}>{t`Voice`}</Text>
              <TextInput
                accessibilityLabel={t`Voice`}
                autoCapitalize="none"
                autoCorrect={false}
                editable={pending === null}
                value={voiceId}
                onChangeText={edit("voiceId", setVoiceId)}
                onBlur={() => {
                  const next = voiceId.trim();
                  if (next && next !== credential.voiceId) void chooseVoice(next);
                  else if (!next) {
                    edited.current.delete("voiceId");
                    setVoiceId(credential.voiceId);
                  }
                }}
                placeholderTextColor={native.tertiaryLabel}
                style={styles.input}
              />
            </>
          ) : null}
          {credential && selected.voiceLookup ? (
            <VoiceIdLookupSection
              key={selected.id}
              provider={selected.id}
              target={target}
              disabled={pending !== null}
              onConfirm={confirmLookedUpVoice}
              onError={setError}
            />
          ) : null}
        </>
      ) : null}
      {deviceSettings && (deviceVoice || (status?.ready && !credential?.realtimeOnly)) ? (
        <NativeActionButton
          disabled={pending !== null}
          label={t`Hear a sample`}
          onPress={() => void testVoice()}
        />
      ) : null}
      {deviceSettings ? (
        <SettingsGroup>
          <SettingsSwitch
            label={t`Call sounds`}
            value={callSounds === true}
            disabled={callSounds === null}
            onChange={(next) => void toggleCallSounds(next)}
          />
          <SettingsSwitch
            label={t`Waiting sound`}
            value={waitSound === true}
            disabled={waitSound === null}
            onChange={(next) => void toggleWaitSound(next)}
          />
          <SettingsSwitch
            label={t`Call greeting`}
            value={callGreeting === true}
            disabled={callGreeting === null}
            onChange={(next) => void toggleCallGreeting(next)}
          />
          <SettingsSwitch
            label={t`Detect call language automatically`}
            value={autoLanguage === true}
            disabled={autoLanguage === null}
            onChange={(next) => void saveCallPref(next, setAutoLanguage, saveCallAutoLanguage)}
          />
        </SettingsGroup>
      ) : null}
    </SettingsScreen>
  );
}
