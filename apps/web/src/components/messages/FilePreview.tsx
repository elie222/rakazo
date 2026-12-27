import { useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import { artifactPreviewKind, isAttachmentModelMimeType } from "@rakazo/contracts";
import { Button, CopyTextFallback, Spinner } from "@rakazo/ui-web";
import { Check, Copy, Download } from "lucide-react";
import { Suspense, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useCopyText } from "../../lib/copy-text";
import type { ArtifactTarget } from "../../lib/pages/artifact-open";
import {
  downloadArtifact,
  downloadArtifactBytes,
  fetchArtifactBytes,
} from "../../lib/pages/artifact-open";
import { lazyComponent } from "../../lib/platform/preload-recovery";
import { errorText } from "../../lib/query/user-error";
import { IconTooltip } from "../IconTooltip";
import { Notice } from "../Notice";
import type { ArtifactFileCardProps } from "./ArtifactFileCard";
import { DownloadError } from "./DownloadError";
import { PdfViewer } from "./PdfViewer";
import { SandboxedHtmlViewer } from "./SandboxedHtmlViewer";

const TextArtifactPreview = lazyComponent(() =>
  import("./TextArtifactPreview").then((module) => module.TextArtifactPreview),
);

const ModelViewer = lazyComponent(() =>
  import("./ModelViewer").then((module) => module.ModelViewer),
);

/** What an opened file shows. Its buttons sit in the dialog's header, before Close. */
export function FilePreview({
  target,
  artifactId,
  name,
  mimeType,
  threadId,
  messageId,
  onPinSent,
  actions,
  onClose,
}: ArtifactFileCardProps & {
  actions: HTMLElement | null;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "ready"; bytes: Uint8Array; text?: string }
    | { status: "error"; message: string }
  >({ status: "loading" });
  const [copied, copy, copyFailed, resetCopy, copyFailedText] = useCopyText();
  const targetBotId = "botId" in target ? target.botId : undefined;
  const isModel = isAttachmentModelMimeType(mimeType);
  const targetGroupId = "groupId" in target ? target.groupId : undefined;

  useEffect(() => {
    let cancelled = false;
    const artifactTarget: ArtifactTarget =
      targetBotId !== undefined ? { botId: targetBotId } : { groupId: targetGroupId! };
    void fetchArtifactBytes(artifactTarget, artifactId)
      .then((bytes) => {
        if (cancelled) return;
        if (isModel || artifactPreviewKind(mimeType) === "pdf") {
          setState({ status: "ready", bytes });
          return;
        }
        try {
          const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          setState({ status: "ready", bytes, text });
        } catch {
          setState({ status: "error", message: t`This file is not valid UTF-8 text.` });
        }
      })
      .catch((error) => {
        if (cancelled) return;
        setState({
          status: "error",
          message: errorText(error, t`Could not load this file.`),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [artifactId, targetBotId, targetGroupId, mimeType, isModel, t]);
  const kind = artifactPreviewKind(mimeType);
  const loadingPreview = (
    <div className="absolute inset-0 grid place-items-center text-muted-foreground">
      <Spinner aria-label={t`Loading preview…`} />
    </div>
  );

  return (
    <>
      {actions &&
        createPortal(
          <>
            {" "}
            {state.status === "ready" &&
            state.text !== undefined &&
            (kind === "markdown" || kind === "text") ? (
              <IconTooltip label={copied ? t`Copied` : t`Copy ${name}`}>
                <Button
                  variant="ghost"
                  size="icon-lg"
                  className="rounded-full text-muted-foreground"
                  aria-label={copied ? t`Copied` : t`Copy ${name}`}
                  onClick={() => void copy(state.text!)}
                >
                  {copied ? <Check /> : <Copy />}
                </Button>
              </IconTooltip>
            ) : null}
            <CopyTextFallback
              open={copyFailed}
              onOpenChange={resetCopy}
              text={copyFailedText}
              label={t`Copy ${name}`}
            />
            <IconTooltip label={t`Download ${name}`}>
              <Button
                variant="ghost"
                size="icon-lg"
                className="rounded-full text-muted-foreground"
                aria-label={t`Download ${name}`}
                onClick={() =>
                  void (async () => {
                    setDownloadError(null);
                    try {
                      if (state.status === "ready")
                        downloadArtifactBytes(name, mimeType, state.bytes);
                      else await downloadArtifact(target, artifactId, name);
                    } catch {
                      setDownloadError(t`Could not download ${name}. Try again.`);
                    }
                  })()
                }
              >
                <Download />
              </Button>
            </IconTooltip>
          </>,
          actions,
        )}
      {downloadError ? (
        <div className="shrink-0 px-5 pt-4">
          <DownloadError message={downloadError} />
        </div>
      ) : null}
      <div className="relative min-h-0 flex-1 overflow-y-auto">
        {state.status === "loading" ? (
          loadingPreview
        ) : state.status === "error" ? (
          <Notice tone="error" className="m-5">
            {state.message}
          </Notice>
        ) : kind === "html" && state.text !== undefined ? (
          <SandboxedHtmlViewer html={state.text} title={name} allowPrint onEscape={onClose} />
        ) : kind === "pdf" ? (
          <PdfViewer bytes={state.bytes} title={name} />
        ) : isModel ? (
          <Suspense fallback={loadingPreview}>
            <ModelViewer
              bytes={state.bytes}
              mimeType={mimeType}
              source={{ target, artifactId, threadId, messageId }}
              onSent={() => {
                onClose();
                onPinSent?.();
              }}
            />
          </Suspense>
        ) : state.text !== undefined && kind === "text" ? (
          <Suspense fallback={loadingPreview}>
            <TextArtifactPreview text={state.text} name={name} />
          </Suspense>
        ) : state.text !== undefined ? (
          <article
            data-file-preview-body
            className="mx-auto w-full max-w-[760px] px-8 py-10 text-body-lg leading-7 text-foreground sm:px-12 sm:py-12"
          >
            <ChatMarkdown>{state.text}</ChatMarkdown>
          </article>
        ) : null}
      </div>
    </>
  );
}
