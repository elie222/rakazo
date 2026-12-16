import { Trans, useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type { Artifact } from "@rakazo/contracts";
import { ARTIFACT_TOO_LARGE, artifactPreviewKind } from "@rakazo/contracts";
import { Button, CopyTextFallback, OptionSelect, SectionHeading, Spinner } from "@rakazo/ui-web";
import { skipToken, useQuery } from "@tanstack/react-query";
import { Check, Copy, Download, Lock, Maximize2, Minimize2 } from "lucide-react";
import { useMemo, useState } from "react";
import { IconTooltip } from "../../components/IconTooltip";
import { VideoPreview } from "../../components/messages/ArtifactFileCard";
import { PdfViewer } from "../../components/messages/PdfViewer";
import { SandboxedHtmlViewer } from "../../components/messages/SandboxedHtmlViewer";
import { TextArtifactPreview } from "../../components/messages/TextArtifactPreview";
import { Notice } from "../../components/Notice";
import { useCopyText } from "../../lib/copy-text";
import { formatRelativeTime } from "../../lib/locale/relative-time";
import {
  decodeArtifactBase64,
  downloadArtifactBytes,
  downloadArtifactContent,
  downloadsArtifactAsStream,
} from "../../lib/pages/artifact-open";
import { selectFilePreviewContents } from "../../lib/pages/file-preview-selection";
import { useObjectUrl } from "../../lib/pages/use-object-url";
import { useSpaceQueries } from "../../lib/query/query";
import { errorCode, errorText } from "../../lib/query/user-error";

export function PreviewPane({
  artifactId,
  maximized,
  onToggleMaximize,
  onEscape,
}: {
  artifactId: string;
  maximized: boolean;
  onToggleMaximize: () => void;
  onEscape: () => void;
}) {
  const { t } = useLingui();
  const [copied, copy, copyFailed, resetCopy, copyFailedText] = useCopyText();
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const queries = useSpaceQueries();
  const versionsQuery = useQuery(
    queries.artifacts.listVersions.queryOptions({
      input: { familyId: artifactId },
    }),
  );
  const versions = versionsQuery.data ?? null;
  const [pickedVersionId, setSelectedVersionId] = useState<string | null>(null);
  const selectedVersionId =
    pickedVersionId ??
    (versions ? (versions[0]?.id ?? artifactId) : versionsQuery.isError ? artifactId : null);
  const selectedVersion = versions?.find((entry) => entry.id === selectedVersionId) ?? null;
  // A listed size over the JSON limit is downloaded. `get` would only answer with that error.
  const knownLarge =
    selectedVersion?.size !== undefined && downloadsArtifactAsStream(selectedVersion.size);
  const artifactQuery = useQuery(
    queries.artifacts.getById.queryOptions({
      input:
        selectedVersionId && !versionsQuery.isPending && !knownLarge
          ? { artifactId: selectedVersionId }
          : skipToken,
    }),
  );
  const bytes = useMemo(
    () => (artifactQuery.data ? decodeArtifactBase64(artifactQuery.data.contentBase64) : null),
    [artifactQuery.data],
  );
  const downloadOnly = knownLarge || errorCode(artifactQuery.error) === ARTIFACT_TOO_LARGE;
  const state:
    | { status: "loading" }
    | { status: "download" }
    | { status: "ready"; artifact: Artifact; bytes: Uint8Array }
    | { status: "error"; message: string } = downloadOnly
    ? { status: "download" }
    : artifactQuery.data && bytes
      ? { status: "ready", artifact: artifactQuery.data, bytes }
      : artifactQuery.error
        ? {
            status: "error",
            message: errorText(artifactQuery.error, t`Could not load this artifact.`),
          }
        : { status: "loading" };
  const shownName =
    state.status === "ready" ? state.artifact.name : (selectedVersion?.name ?? null);

  return (
    <section
      aria-label={shownName ?? t`Preview`}
      onKeyDown={(event) =>
        selectFilePreviewContents(
          event,
          event.currentTarget.querySelector("[data-file-preview-body]"),
        )
      }
      className="flex min-w-0 flex-1 flex-col"
    >
      <header className="flex items-center gap-3 border-b border-border px-6 py-3">
        <div className="min-w-0 flex-1">
          <SectionHeading as="h2" variant="title" className="truncate">
            {shownName}
          </SectionHeading>
          {state.status === "ready" && state.artifact.description ? (
            <p className="truncate text-body-sm text-muted-foreground">
              {state.artifact.description}
            </p>
          ) : null}
        </div>
        {versions && versions.length > 1 && selectedVersionId ? (
          <OptionSelect
            aria-label={t`Version`}
            className="w-auto shrink-0 text-body-sm"
            value={selectedVersionId}
            options={versions.map((entry) => ({
              value: entry.id,
              label: `v${entry.version} (${formatRelativeTime(entry.createdAt)})`,
            }))}
            onValueChange={(versionId) => {
              setDownloadError(null);
              setSelectedVersionId(versionId);
            }}
          />
        ) : null}
        {state.status === "ready" ? (
          <>
            {["markdown", "text"].includes(artifactPreviewKind(state.artifact.mimeType)) ? (
              <IconTooltip label={copied ? t`Copied` : t`Copy ${state.artifact.name}`}>
                <Button
                  variant="outline"
                  size="icon"
                  className="text-muted-foreground"
                  aria-label={copied ? t`Copied` : t`Copy ${state.artifact.name}`}
                  onClick={() => void copy(new TextDecoder("utf-8").decode(state.bytes))}
                >
                  {copied ? (
                    <Check size={15} strokeWidth={1.9} />
                  ) : (
                    <Copy size={15} strokeWidth={1.9} />
                  )}
                </Button>
              </IconTooltip>
            ) : null}
            <CopyTextFallback
              open={copyFailed}
              onOpenChange={resetCopy}
              text={copyFailedText}
              label={t`Copy ${state.artifact.name}`}
            />
          </>
        ) : null}
        {state.status === "ready" || state.status === "download" ? (
          <>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setDownloadError(null);
                if (state.status === "ready") {
                  downloadArtifactBytes(state.artifact.name, state.artifact.mimeType, state.bytes);
                  return;
                }
                const name = shownName ?? "download";
                const id = selectedVersionId;
                if (!id) return;
                void downloadArtifactContent(null, id, name).catch(() => {
                  setDownloadError(t`Could not download ${name}. Try again.`);
                });
              }}
            >
              <Download className="me-1.5" size={15} strokeWidth={1.9} />
              <Trans>Download</Trans>
            </Button>
            <IconTooltip label={maximized ? t`Show list` : t`Maximize`}>
              <Button
                variant="outline"
                size="icon"
                aria-label={maximized ? t`Show list` : t`Maximize`}
                onClick={onToggleMaximize}
                className="text-muted-foreground"
              >
                {maximized ? (
                  <Minimize2 size={15} strokeWidth={1.9} />
                ) : (
                  <Maximize2 size={15} strokeWidth={1.9} />
                )}
              </Button>
            </IconTooltip>
          </>
        ) : null}
      </header>

      <div className="min-h-0 flex-1 p-5">
        {state.status === "download" ? (
          downloadError ? (
            <Notice tone="error">{downloadError}</Notice>
          ) : null
        ) : state.status === "loading" ? (
          <div className="grid h-full place-items-center text-body text-muted-foreground/80">
            <Spinner aria-label={t`Loading…`} />
          </div>
        ) : state.status === "error" ? (
          <Notice tone="error">{state.message}</Notice>
        ) : (
          <div className="relative h-full overflow-hidden rounded-2xl border border-border">
            <ArtifactPreview artifact={state.artifact} bytes={state.bytes} onEscape={onEscape} />
            {state.artifact.mimeType === "text/html" ? (
              <div className="absolute bottom-3 end-3 flex items-center gap-1.5 rounded-full bg-black/70 px-2.5 py-1.5 text-caption text-white">
                <Lock size={12} strokeWidth={2} />
                <span>
                  <Trans>Isolated preview: no access to your account</Trans>
                </span>
              </div>
            ) : null}
          </div>
        )}
      </div>
    </section>
  );
}

function ArtifactPreview({
  artifact,
  bytes,
  onEscape,
}: {
  artifact: Artifact;
  bytes: Uint8Array;
  onEscape?: () => void;
}) {
  switch (artifactPreviewKind(artifact.mimeType)) {
    case "html":
      return (
        <SandboxedHtmlViewer
          html={new TextDecoder("utf-8").decode(bytes)}
          title={artifact.name}
          onEscape={onEscape}
        />
      );
    case "markdown":
      return (
        <div className="h-full overflow-y-auto bg-background">
          <article
            data-file-preview-body
            // biome-ignore lint/a11y/noNoninteractiveTabindex: Focus the file body for keyboard selection.
            tabIndex={0}
            className="mx-auto w-full max-w-[760px] px-8 py-10 text-body-lg leading-7 text-foreground"
          >
            <ChatMarkdown>{new TextDecoder("utf-8").decode(bytes)}</ChatMarkdown>
          </article>
        </div>
      );
    case "text":
      return (
        <div className="h-full overflow-auto bg-background">
          <TextArtifactPreview text={new TextDecoder("utf-8").decode(bytes)} name={artifact.name} />
        </div>
      );
    case "pdf":
      return <PdfViewer bytes={bytes} title={artifact.name} />;
    case "video":
      return <VideoPreview bytes={bytes} name={artifact.name} />;
    case "image":
      return <ImagePreview bytes={bytes} mimeType={artifact.mimeType} name={artifact.name} />;
    case "none":
      return (
        <div className="grid h-full place-items-center px-6 text-center text-body text-muted-foreground/80">
          <Trans>Preview isn't available for this file type. Download it to view it.</Trans>
        </div>
      );
  }
}

function ImagePreview({
  bytes,
  mimeType,
  name,
}: {
  bytes: Uint8Array;
  mimeType: string;
  name: string;
}) {
  const url = useObjectUrl(bytes, mimeType);
  if (!url) return null;
  return (
    <div className="grid h-full place-items-center overflow-auto bg-muted/40 p-4">
      <img src={url} alt={name} className="max-h-full max-w-full rounded-lg shadow-sm" />
    </div>
  );
}
