import { useLingui } from "@lingui/react/macro";
import { recognitionLocaleTag, resolveTinyAsrTarget } from "@rakazo/core";
import { useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { errorText } from "../../lib/api/user-error";
import { deviceLanguage, getActiveUiLocale } from "../../lib/i18n/i18n";
import {
  clearTinyAsrDownloads,
  downloadedTinyAsrPackFiles,
  ensureTinyAsrPackDownloaded,
  isTinyAsrNativeAvailable,
} from "../../lib/voice/tinyasr-models";
import { loadTinyAsrEnabled, saveTinyAsrEnabled } from "../../lib/voice/tinyasr-preference";
import { NativeActionButton } from "../native/native-action-button";
import { SettingsGroup, SettingsSwitch } from "../settings/settings-group";

export function TinyAsrSettingsSection({
  disabled,
  onError,
}: {
  disabled: boolean;
  onError: (message: string | null) => void;
}) {
  const { t } = useLingui();
  const available = isTinyAsrNativeAvailable();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [cachedCount, setCachedCount] = useState(0);

  useFocusEffect(
    useCallback(() => {
      if (!available) return;
      let active = true;
      void Promise.all([loadTinyAsrEnabled(), downloadedTinyAsrPackFiles()]).then(
        ([saved, files]) => {
          if (!active) return;
          setEnabled(saved);
          setCachedCount(files.length);
        },
      );
      return () => {
        active = false;
      };
    }, [available]),
  );

  if (!available) return null;

  return (
    <>
      <SettingsGroup>
        <SettingsSwitch
          label={downloading ? t`Downloading offline speech model…` : t`Offline speech model`}
          value={enabled === true}
          disabled={disabled || enabled === null || downloading}
          onChange={(next) => {
            void (async () => {
              onError(null);
              if (!next) {
                setEnabled(false);
                await saveTinyAsrEnabled(false);
                return;
              }
              const targetPack = resolveTinyAsrTarget(
                recognitionLocaleTag(getActiveUiLocale(), await deviceLanguage()),
              );
              if (!targetPack) {
                onError(t`This language is not supported by the offline speech model yet.`);
                return;
              }
              setDownloading(true);
              try {
                await ensureTinyAsrPackDownloaded(targetPack.pack.file);
                await saveTinyAsrEnabled(true);
                setEnabled(true);
                setCachedCount((await downloadedTinyAsrPackFiles()).length);
              } catch (err) {
                setEnabled(false);
                onError(errorText(err, t`Could not download the offline speech model.`));
              } finally {
                setDownloading(false);
              }
            })();
          }}
        />
      </SettingsGroup>
      {cachedCount > 0 && !downloading ? (
        <NativeActionButton
          disabled={disabled}
          prominence="secondary"
          label={t`Remove downloaded model`}
          onPress={() => {
            void (async () => {
              await clearTinyAsrDownloads();
              setCachedCount(0);
              if (enabled) {
                setEnabled(false);
                await saveTinyAsrEnabled(false);
              }
            })();
          }}
        />
      ) : null}
    </>
  );
}
