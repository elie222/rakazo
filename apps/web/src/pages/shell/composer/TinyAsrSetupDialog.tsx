import { Trans, useLingui } from "@lingui/react/macro";
import { Button, FormActions } from "@rakazo/ui-web";
import { useEffect, useRef, useState } from "react";
import { Notice } from "../../../components/Notice";
import { OverlayDialog } from "../../../components/OverlayDialog";
import { recognitionLanguage, systemSpeechAvailable } from "../../../lib/calls/dictation";
import {
  defaultLocalTranscriptionEngine,
  localTranscriptionModel,
  localTranscriptionPrompted,
} from "../../../lib/calls/tinyasr-preference";
import { errorText } from "../../../lib/query/user-error";

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * First-time prompt when tapping the microphone without a cloud transcription provider:
 * lets the user download the offline speech model or stick with the OS/browser recognizer.
 */
export function TinyAsrSetupDialog({
  onClose,
  onReady,
}: {
  onClose: () => void;
  onReady: () => void;
}) {
  const { t } = useLingui();
  const engine = defaultLocalTranscriptionEngine;
  const hasSystem = systemSpeechAvailable();
  const locale = recognitionLanguage();
  const estimatedMb = engine.estimateDownloadMb(locale);
  const sizeMb = Math.round(estimatedMb ?? 33);
  const [downloading, setDownloading] = useState<{ loaded: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    [],
  );

  async function chooseOfflineModel() {
    if (estimatedMb === null) {
      setError(t`This language is not supported by the offline speech model yet.`);
      return;
    }
    setError(null);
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
      localTranscriptionModel.set(engine.id);
      localTranscriptionPrompted.set(true);
      onClose();
      onReady();
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(errorText(err, t`Could not download the offline speech model.`));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setDownloading(null);
      }
    }
  }

  function chooseSystem() {
    abortRef.current?.abort();
    localTranscriptionPrompted.set(true);
    onClose();
    onReady();
  }

  return (
    <OverlayDialog
      onClose={onClose}
      size="md"
      testId="tinyasr-setup-dialog"
      title={<Trans>Offline dictation</Trans>}
      closeLabel={t`Close offline dictation setup`}
      closeDisabled={downloading !== null}
    >
      <div className="space-y-4">
        <p className="text-body-sm text-muted-foreground">
          <Trans>
            Download an offline speech model (~{sizeMb} MB) to transcribe on this device without
            Apple, Windows, or a remote server. You can change this anytime in Voice settings.
          </Trans>
        </p>
        {downloading ? (
          <p className="text-body-sm tabular-nums text-foreground" role="status">
            {downloading.total > 0
              ? t`Downloading model (${formatMegabytes(downloading.loaded)} / ${formatMegabytes(downloading.total)})…`
              : t`Downloading model…`}
          </p>
        ) : null}
        {error ? <Notice tone="error">{error}</Notice> : null}
        <FormActions>
          {hasSystem ? (
            <Button
              type="button"
              variant="outline"
              disabled={downloading !== null}
              onClick={chooseSystem}
            >
              <Trans>Use system speech</Trans>
            </Button>
          ) : (
            <Button type="button" variant="ghost" disabled={downloading !== null} onClick={onClose}>
              <Trans>Not now</Trans>
            </Button>
          )}
          <Button
            type="button"
            variant="default"
            disabled={downloading !== null || estimatedMb === null}
            onClick={() => void chooseOfflineModel()}
          >
            {downloading ? <Trans>Downloading…</Trans> : <Trans>Download</Trans>}
          </Button>
        </FormActions>
      </div>
    </OverlayDialog>
  );
}
