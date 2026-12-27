import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { ModelApiProtocol, ModelSettings, ThinkingLevel } from "@rakazo/contracts";
import {
  connectedModelLabel,
  MAX_MODEL_CONTEXT_WINDOW,
  MAX_MODEL_MAX_TOKENS,
  OPENAI_COMPATIBLE_PROVIDER_ID,
} from "@rakazo/contracts";
import type { ModelSettingsFields } from "@rakazo/core";
import {
  catalogEntryFor,
  connectionServesModel,
  modelCapabilitiesConfigurable,
  modelHasOwnSettings,
  modelSettingsDefaults,
  modelSettingsForm,
} from "@rakazo/core";
import { modelProtocolOverrides, modelTestMessage } from "@rakazo/i18n/model-provider";
import { thinkingLevelLabel } from "@rakazo/i18n/thinking-level";
import type { QueryFunction } from "@tanstack/react-query";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { AccessibilityInfo, Alert, Keyboard, Text } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { LimitField } from "../../components/models/model-connection-fields";
import { createModelsStyles } from "../../components/models/model-connection-styles";
import { ResponseTimeoutRow } from "../../components/models/response-timeout-row";
import { NativeActionButton } from "../../components/native/native-action-button";
import { SettingsGroup, SettingsSwitch } from "../../components/settings/settings-group";
import { SettingsScreen } from "../../components/settings/settings-screen";
import { LoadingIndicator } from "../../components/ui/loading-indicator";
import { MenuPicker } from "../../components/ui/menu-picker";
import type { MobileMe, MobileModel, MobileModelCredential } from "../../lib/api/mobile-types";
import { errorText } from "../../lib/api/user-error";
import { MODEL_CONNECT_TIMEOUT_MS } from "../../lib/models/model-connection-request";
import { useThemedStyles } from "../../lib/native/native";
import { useScreenHeader } from "../../lib/navigation/screen-header";
import {
  formRead,
  queryClient,
  taggedQueryKey,
  targetRpcQuery,
  useSave,
} from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import type { SettingsTarget } from "../../lib/query/settings-target";
import { settingsTarget } from "../../lib/query/settings-target";

type ModelRoute = { credentialId: string; modelId: string; spaceId?: string };

/** The connection, the model's catalog entry and the account, or null once the connection no longer runs the model. */
type ModelRead = {
  credential: MobileModelCredential;
  entry: MobileModel | undefined;
  me: MobileMe;
} | null;

/** The connection, catalog and account as one read, so the form never shows them apart. */
function modelRead(
  target: SettingsTarget,
  { credentialId, modelId }: ModelRoute,
  notFound: string,
) {
  const credentialsRead = targetRpcQuery(target, "models/credentials");
  const catalogRead = targetRpcQuery(target, "models/list");
  const meRead = targetRpcQuery(target, "me");
  const queryFn: QueryFunction<ModelRead> = async (context) => {
    const [credentials, catalog, me] = await Promise.all([
      credentialsRead.queryFn(context),
      catalogRead.queryFn(context),
      meRead.queryFn(context),
    ]);
    const credential = credentials.find((item) => item.id === credentialId);
    if (!credential) throw new Error(notFound);
    if (!connectionServesModel(credential, catalog, modelId)) return null;
    return { credential, entry: catalogEntryFor(catalog, credential.provider, modelId), me };
  };
  return {
    queryKey: taggedQueryKey<ModelRead>([
      ...credentialsRead.queryKey,
      ...meRead.queryKey,
      "models/list",
      credentialId,
      modelId,
    ]),
    queryFn,
  };
}

/** One model's own settings on the connection that runs it. */
export default function ModelSettingsScreen() {
  const {
    credentialId = "",
    modelId = "",
    spaceId,
  } = useLocalSearchParams<{
    credentialId?: string;
    modelId?: string;
    spaceId?: string;
  }>();
  // Keyed by what it edits, so another model never starts from this one's unsaved edits.
  return (
    <ModelSettingsForm
      key={JSON.stringify([spaceId, credentialId, modelId])}
      credentialId={credentialId}
      modelId={modelId}
      spaceId={spaceId}
    />
  );
}

function ModelSettingsForm(route: ModelRoute) {
  const { credentialId, modelId, spaceId } = route;
  const styles = useThemedStyles(createModelsStyles);
  const router = useRouter();
  const { t } = useLingui();
  const target = useMemo(() => settingsTarget(spaceId), [spaceId]);
  // Every read answers with its own object, so an edit can tell which read it was made on.
  const read = {
    ...formRead(modelRead(target, route, t`Connection not found`)),
    structuralSharing: false,
  };
  // Read again on each return to the screen. Not on app foreground: a read replaces the draft.
  const query = useScreenQuery(read, { onForeground: false });
  // A copy read before this screen opened is not what the form may start from.
  const loaded = query.isFetchedAfterMount ? query.data : undefined;
  // Edits belong to the read they were made on; the next one starts from what is saved.
  const [draft, setDraft] = useState<{
    on: ModelRead;
    fields: Partial<ModelSettingsFields>;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; on?: ModelRead }>();

  const readError = query.isError ? errorText(query.error, t`Could not load model settings`) : null;
  const reading = query.isFetching;
  // What a read settles as: its failure shows until an edit or a read that succeeds.
  useEffect(() => {
    if (!reading) setError(readError);
  }, [reading, readError]);

  const removed = loaded === null;
  useEffect(() => {
    if (removed) router.replace({ pathname: "/models", params: spaceId ? { spaceId } : {} });
  }, [removed, router, spaceId]);

  function announce(next: { error?: string; notice?: string }, on?: ModelRead) {
    if (on && on !== queryClient.getQueryData(read.queryKey)) return;
    setError(next.error ?? null);
    setNotice(next.notice ? { text: next.notice, on } : undefined);
    const message = next.error ?? next.notice;
    if (message) AccessibilityInfo.announceForAccessibility(message);
  }

  const change = useSave({
    target,
    save: (settings: ModelSettings, send) =>
      send("models/saveModelSettings", { credentialId, modelId, settings }),
    stale: [read.queryKey],
    onSaved: () => {
      const reread = queryClient.getQueryState(read.queryKey);
      announce(
        reread?.status === "error"
          ? { error: errorText(reread.error, t`Could not load model settings`) }
          : { notice: t`Saved.` },
      );
    },
    onFailed: (err) => announce({ error: errorText(err, t`Could not save model settings`) }),
  });
  const check = useSave({
    target,
    save: (_, send) =>
      send(
        "models/testCompatibleModel",
        { credentialId, modelId },
        { timeoutMs: MODEL_CONNECT_TIMEOUT_MS },
      ),
    onSaved: (result) => announce({ notice: modelTestMessage(result) }, loaded),
    onFailed: (err) => announce({ error: errorText(err, t`Could not test model`) }, loaded),
  });
  const pending = change.pending || check.pending || reading;

  const entry = loaded?.entry;
  const title = connectedModelLabel(loaded?.credential, modelId, entry);
  const form = loaded
    ? modelSettingsForm(
        loaded.credential,
        entry,
        modelId,
        draft?.on === loaded ? draft.fields : undefined,
      )
    : undefined;
  useScreenHeader({
    title: title || undefined,
    action: form?.dirty ? { label: t`Save`, busy: pending, onPress: () => save() } : null,
  });

  if (!loaded || !form) {
    return (
      <SafeAreaView edges={["bottom"]} style={[styles.screen, styles.centered]}>
        {error ? <Text style={styles.error}>{error}</Text> : <LoadingIndicator />}
      </SafeAreaView>
    );
  }

  const shown = loaded;
  const { credential, me } = shown;
  const provider = credential.provider;
  const { thinkingLevels, request, fields } = form;
  const runs = credential.modelDefaults?.[modelId];
  const defaults = modelSettingsDefaults(provider, entry, runs);
  const capabilities = modelCapabilitiesConfigurable(provider, entry);

  function update(patch: Partial<ModelSettingsFields>) {
    setDraft((current) => ({
      on: shown,
      fields: { ...(current?.on === shown ? current.fields : undefined), ...patch },
    }));
    announce({});
  }

  function save() {
    Keyboard.dismiss();
    if (request.status === "invalid") {
      announce({
        error:
          request.field === "contextWindow"
            ? t`Enter a whole number from 1 to ${ph({ max: MAX_MODEL_CONTEXT_WINDOW })} for the context limit.`
            : request.field === "maxTokens"
              ? t`Enter a whole number from 1 to ${ph({ max: MAX_MODEL_MAX_TOKENS })} for maximum output tokens.`
              : request.field === "outputRoom"
                ? t`Maximum output tokens must be below the context limit.`
                : t`Enter a whole number from 1 to 1000 for the image limit.`,
      });
      return;
    }
    change.run(request.settings);
  }

  return (
    <SettingsScreen
      contentContainerStyle={styles.content}
      keyboardDismissMode="on-drag"
      keyboardShouldPersistTaps="handled"
    >
      <LimitField
        label={t`Context limit`}
        value={fields.contextWindow}
        onChangeText={(contextWindow) => update({ contextWindow })}
        maxLength={String(MAX_MODEL_CONTEXT_WINDOW).length}
        placeholder={defaults.contextWindow?.toString()}
        busy={pending}
      />
      <LimitField
        label={t`Maximum output tokens`}
        value={fields.maxTokens}
        onChangeText={(maxTokens) => update({ maxTokens })}
        maxLength={String(MAX_MODEL_MAX_TOKENS).length}
        placeholder={defaults.maxTokens?.toString()}
        busy={pending}
      />
      {me.modelResponseTimeoutMinutes !== undefined ? (
        <ResponseTimeoutRow
          value={fields.responseTimeoutMinutes ? Number(fields.responseTimeoutMinutes) : null}
          inherited={credential.responseTimeoutMinutes ?? me.modelResponseTimeoutMinutes}
          onChange={(responseTimeoutMinutes) =>
            update({
              responseTimeoutMinutes:
                responseTimeoutMinutes === null ? "" : String(responseTimeoutMinutes),
            })
          }
          disabled={pending}
        />
      ) : null}
      {capabilities ? (
        <SettingsGroup>
          <SettingsSwitch
            label={t`Supports images`}
            value={fields.images}
            onChange={(images) => update({ images })}
            disabled={pending}
          />
          <MenuPicker
            label={t`Thinking`}
            choices={thinkingLevels.map((level) => ({
              key: level,
              label: thinkingLevelLabel(level),
            }))}
            value={fields.thinkingLevel}
            onChange={(thinkingLevel) => update({ thinkingLevel: thinkingLevel as ThinkingLevel })}
            disabled={pending}
          />
          {provider === OPENAI_COMPATIBLE_PROVIDER_ID ? (
            <MenuPicker
              label={t`Protocol`}
              choices={modelProtocolOverrides(credential.apiProtocol)}
              value={fields.apiProtocol ?? ""}
              onChange={(value) =>
                update({ apiProtocol: (value || undefined) as ModelApiProtocol | undefined })
              }
              disabled={pending}
            />
          ) : null}
        </SettingsGroup>
      ) : null}
      {fields.images ? (
        <LimitField
          label={t`Maximum images per request`}
          value={fields.maxImagesPerPrompt}
          onChangeText={(maxImagesPerPrompt) => update({ maxImagesPerPrompt })}
          maxLength={4}
          busy={pending}
        />
      ) : null}
      {provider === OPENAI_COMPATIBLE_PROVIDER_ID && !form.dirty ? (
        <NativeActionButton
          disabled={pending}
          busy={check.pending}
          label={t`Test model`}
          prominence="secondary"
          onPress={() =>
            Alert.alert(
              t`Test model?`,
              t`Send a sample request to the saved model. Your provider may charge for it. No tools will run.`,
              [
                { text: t`Cancel`, style: "cancel" },
                {
                  text: t`Test model`,
                  onPress: () => {
                    if (queryClient.getQueryData(read.queryKey) !== shown) return;
                    announce({});
                    check.run();
                  },
                },
              ],
            )
          }
        />
      ) : null}
      {modelHasOwnSettings(credential, modelId) ? (
        <NativeActionButton
          disabled={pending}
          fill={false}
          label={t`Reset to defaults`}
          onPress={() => change.run({})}
          prominence="secondary"
          variant="text"
        />
      ) : null}
      {error ? (
        <Text style={styles.error}>{error}</Text>
      ) : notice && (!notice.on || notice.on === loaded) ? (
        <Text style={styles.secondary}>{notice.text}</Text>
      ) : null}
    </SettingsScreen>
  );
}
