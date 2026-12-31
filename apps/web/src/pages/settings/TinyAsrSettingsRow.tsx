import { Trans, useLingui } from "@lingui/react/macro";
import { Button, toast } from "@rakazo/ui-web";
import { useEffect, useRef, useState } from "react";
import { SettingsSwitchRow } from "../../components/settings/SettingsRows";
import { recognitionLanguage } from "../../lib/calls/dictation";
import {
  defaultLocalTranscriptionEngine,
  localTranscriptionModel,
} from "../../lib/calls/tinyasr-preference";
import { errorText } from "../../lib/query/user-error";

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function TinyAsrSettingsRow() {
  const { t } = useLingui();
  const model = localTranscriptionModel.use();
  const engine = defaultLocalTranscriptionEngine;
  const enabled = model === engine.id;
  const [cachedCount, setCachedCount] = useState(0);
  const [downloading, setDownloading] = useState<{ loaded: number; total: number } | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    let active = true;
    void engine.cachedPackCount().then((count) => {
      if (active) setCachedCount(count);
    });
    return () => {
      active = false;
      abortRef.current?.abort();
    };
  }, [engine]);

  if (!engine.isSupported()) return null;

  const locale = recognitionLanguage();
  const estimatedMb = engine.estimateDownloadMb(locale);
  const progressLabel = downloading
    ? downloading.total > 0
      ? t`Downloading offline speech model (${formatMegabytes(downloading.loaded)} / ${formatMegabytes(downloading.total)})…`
      : t`Downloading offline speech model…`
    : undefined;

  async function toggle(checked: boolean) {
    abortRef.current?.abort();
    abortRef.current = null;
    if (!checked) {
      setDownloading(null);
      localTranscriptionModel.set("system");
      return;
    }
    if (estimatedMb === null) {
      toast.error(t`This language is not supported by the offline speech model yet.`);
      return;
    }
    localTranscriptionModel.set(engine.id);
    const controller = new AbortController();
    abortRef.current = controller;
    setDownloading({ loaded: 0, total: Math.round(estimatedMb * 1024 * 1024) });
    try {
      await engine.downloadForLocale(
        locale,
        (progress) => {
          if (!controller.signal.aborted) setDownloading(progress);
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setCachedCount(await engine.cachedPackCount());
    } catch (error) {
      if (controller.signal.aborted) return;
      localTranscriptionModel.set("system");
      toast.error(errorText(error, t`Could not download the offline speech model.`));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setDownloading(null);
      }
    }
  }

  async function removeModels() {
    abortRef.current?.abort();
    abortRef.current = null;
    setDownloading(null);
    await engine.clearCache();
    setCachedCount(0);
    if (enabled) localTranscriptionModel.set("system");
  }

  return (
    <SettingsSwitchRow
      label={t`Offline speech model`}
      description={progressLabel}
      checked={enabled}
      disabled={downloading !== null}
      onCheckedChange={(checked) => void toggle(checked)}
    >
      {cachedCount > 0 && downloading === null ? (
        <div className="mt-2">
          <Button type="button" variant="ghost" size="sm" onClick={() => void removeModels()}>
            <Trans>Remove downloaded model</Trans>
          </Button>
        </div>
      ) : null}
    </SettingsSwitchRow>
  );
}
