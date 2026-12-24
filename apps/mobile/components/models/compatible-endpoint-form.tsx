import { useLingui } from "@lingui/react/macro";
import type { useListSearch } from "@rakazo/chat-ui/hooks";
import type { ModelApiProtocol, ModelHeaderRow } from "@rakazo/contracts";
import {
  compatibleModelLabel,
  isUnlistedCompatibleModel,
  offersFoundModels,
  sameCompatibleModelEndpoint,
  toggleEnabledModelId,
} from "@rakazo/core";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import { useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { native, useThemedStyles } from "../../lib/native/native";
import { HeaderRowsEditor } from "../integrations/header-rows-editor";
import { NativeActionButton } from "../native/native-action-button";
import { NativeSwitch } from "../native/native-switch";
import { SettingsRow, SettingsSwitch } from "../settings/settings-group";
import { ListSearchInput } from "../ui/list-search-input";
import { MenuPickerMenu } from "../ui/menu-picker";
import { Checkmark } from "../ui/row-accessories";
import { DisclosureRow } from "./model-connection-fields";
import { createModelsStyles } from "./model-connection-styles";

type CompatibleEndpointFormProps = {
  busy: boolean;
  probing: boolean;
  baseUrl: string;
  onChangeBaseUrl: (next: string) => void;
  hasPreset: boolean;
  keyField: ReactNode;
  showModelPicker: boolean;
  onToggleModelPicker: () => void;
  showConnectionOptions: boolean;
  apiProtocol: ModelApiProtocol;
  onChangeProtocol: (next: ModelApiProtocol) => void;
  sessionAffinity: boolean;
  onChangeSessionAffinity: (next: boolean) => void;
  probeError: string | null;
  onRetryProbe: () => void;
  search: ReturnType<typeof useListSearch<string>>;
  compatibleRows: string[];
  modelId: string;
  onSelectModel: (modelId: string) => void;
  enabledModelIds: string[];
  setEnabledModelIds: Dispatch<SetStateAction<string[]>>;
  probeLabels?: Record<string, string>;
  probeModels: string[];
  showAdvanced: boolean;
  onToggleAdvanced: () => void;
  headerRows: ModelHeaderRow[];
  onChangeHeaderRows: (rows: ModelHeaderRow[]) => void;
  savedHeaderPlaceholder: (row: ModelHeaderRow) => boolean;
};

/** The server, protocol, models, and headers of an OpenAI-compatible connection. */
export function CompatibleEndpointForm({
  busy,
  probing,
  baseUrl,
  onChangeBaseUrl,
  hasPreset,
  keyField,
  showModelPicker,
  onToggleModelPicker,
  showConnectionOptions,
  apiProtocol,
  onChangeProtocol,
  sessionAffinity,
  onChangeSessionAffinity,
  probeError,
  onRetryProbe,
  search,
  compatibleRows,
  modelId,
  onSelectModel,
  enabledModelIds,
  setEnabledModelIds,
  probeLabels,
  probeModels,
  showAdvanced,
  onToggleAdvanced,
  headerRows,
  onChangeHeaderRows,
  savedHeaderPlaceholder,
}: CompatibleEndpointFormProps) {
  const styles = useThemedStyles(createModelsStyles);
  const { t } = useLingui();
  const manual = t`Other model…`;
  const protocolChoices: { key: ModelApiProtocol; label: string }[] = [
    { key: "chat-completions", label: t`Chat Completions` },
    { key: "responses", label: t`Responses` },
    { key: "anthropic-messages", label: t`Anthropic Messages` },
  ];
  const apiProtocolLabel = protocolChoices.find((choice) => choice.key === apiProtocol)?.label;
  // Typing an id belongs to the server it was chosen for.
  const [typingAt, setTypingAt] = useState<string | null>(null);
  const listed = offersFoundModels(
    compatibleRows,
    modelId,
    typingAt !== null && sameCompatibleModelEndpoint(typingAt, baseUrl),
  );
  const pickerOpen = compatibleRows.length > 0 && showModelPicker;

  return (
    <>
      {hasPreset ? null : (
        <>
          <Text style={styles.sectionTitle}>{t`Server URL`}</Text>
          <TextInput
            accessibilityLabel={t`OpenAI-compatible server URL`}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!busy}
            onChangeText={onChangeBaseUrl}
            onBlur={() => onChangeBaseUrl(baseUrl)}
            placeholder={t`http://127.0.0.1:8000/v1`}
            placeholderTextColor={native.tertiaryLabel}
            style={styles.keyInput}
            value={baseUrl}
          />
        </>
      )}
      {keyField}
      {compatibleRows.length ? (
        <DisclosureRow label={t`Model`} expanded={showModelPicker} onPress={onToggleModelPicker} />
      ) : (
        <Text style={[styles.sectionTitle, { marginTop: 12 }]}>{t`Model`}</Text>
      )}
      {listed && !showModelPicker ? (
        <Text style={styles.secondary}>
          {compatibleModelLabel(probeLabels, modelId) || t`Choose a model`}
        </Text>
      ) : null}
      {pickerOpen && search.showSearch ? (
        <ListSearchInput query={search.query} setQuery={search.setQuery} />
      ) : null}
      {pickerOpen ? (
        <View style={styles.card}>
          {search.visible.map((entry) => (
            // The switch sits beside the radio, not inside it: an accessible
            // Pressable would merge it into the row and hide it from VoiceOver.
            <View key={entry} style={styles.modelRow}>
              <Pressable
                accessibilityRole="radio"
                accessibilityState={{ selected: entry === modelId }}
                disabled={probing}
                onPress={() => {
                  setTypingAt(null);
                  onSelectModel(entry);
                  onToggleModelPicker();
                }}
                style={({ pressed }) => [
                  styles.modelRowChoice,
                  probing && styles.disabled,
                  pressed && styles.pressed,
                ]}
              >
                <Text style={styles.modelLabel}>{compatibleModelLabel(probeLabels, entry)}</Text>
                {entry === modelId ? <Checkmark /> : null}
              </Pressable>
              <NativeSwitch
                accessibilityLabel={compatibleModelLabel(probeLabels, entry)}
                value={entry === modelId || enabledModelIds.includes(entry)}
                onValueChange={(value) =>
                  setEnabledModelIds((current) => toggleEnabledModelId(current, entry, value))
                }
                disabled={busy || entry === modelId}
              />
            </View>
          ))}
          <Pressable
            accessibilityRole="radio"
            accessibilityState={{ selected: false }}
            disabled={probing}
            onPress={() => {
              setTypingAt(baseUrl);
              // A typed id the server did not list is kept for editing.
              if (compatibleRows.includes(modelId)) onSelectModel("");
              onToggleModelPicker();
            }}
            style={({ pressed }) => [
              styles.modelRow,
              probing && styles.disabled,
              pressed && styles.pressed,
            ]}
          >
            <Text style={styles.modelLabel}>{manual}</Text>
          </Pressable>
        </View>
      ) : null}
      {listed ? null : (
        <>
          <TextInput
            accessibilityLabel={t`Model id`}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!busy && !probing}
            onChangeText={(next) => {
              setTypingAt(baseUrl);
              onSelectModel(next);
            }}
            placeholder={t`exact-model-id`}
            placeholderTextColor={native.tertiaryLabel}
            style={styles.keyInput}
            value={modelId}
          />
          {compatibleRows.length ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setTypingAt(null);
                onSelectModel("");
              }}
              style={({ pressed }) => [pressed && styles.pressed]}
            >
              <Text style={styles.textAction}>{t`Use a found model`}</Text>
            </Pressable>
          ) : null}
        </>
      )}
      {isUnlistedCompatibleModel(modelId, probeModels) ? (
        <Text style={styles.secondary} accessibilityLiveRegion="polite">
          {t`The server didn’t list this model.`}
        </Text>
      ) : null}
      {probing ? (
        <Text style={styles.secondary} accessibilityLiveRegion="polite">{t`Finding…`}</Text>
      ) : null}
      {probeError ? (
        <>
          <Text style={styles.error} accessibilityLiveRegion="polite">
            {probeError}
          </Text>
          <NativeActionButton
            disabled={busy}
            fill={false}
            label={t`Try again`}
            prominence="secondary"
            onPress={onRetryProbe}
          />
        </>
      ) : null}
      {showConnectionOptions ? (
        <>
          <DisclosureRow label={t`Advanced`} expanded={showAdvanced} onPress={onToggleAdvanced} />
          {showAdvanced ? (
            <>
              <MenuPickerMenu
                label={t`Protocol`}
                choices={protocolChoices}
                value={apiProtocol}
                disabled={busy}
                onChange={(value) => {
                  onChangeProtocol(value as ModelApiProtocol);
                }}
              >
                <View>
                  <SettingsRow
                    title={t`Protocol`}
                    value={apiProtocolLabel}
                    chevron="down"
                    accessibilityRole="button"
                    accessible
                    accessibilityLabel={t`Protocol`}
                    accessibilityState={{ disabled: busy }}
                    accessibilityValue={{ text: apiProtocolLabel }}
                  />
                </View>
              </MenuPickerMenu>
              <SettingsSwitch
                label={t`Send a stable session ID per chat`}
                value={sessionAffinity}
                disabled={busy}
                onChange={onChangeSessionAffinity}
              />
              <HeaderRowsEditor
                rows={headerRows}
                onChange={onChangeHeaderRows}
                disabled={busy}
                savedValuePlaceholder={savedHeaderPlaceholder}
              />
            </>
          ) : null}
        </>
      ) : null}
    </>
  );
}
