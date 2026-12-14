import { Trans, useLingui } from "@lingui/react/macro";
import type { Bot } from "@rakazo/contracts";
import {
  BOT_COLOR_LIST,
  BOT_DESCRIPTION_MAX_LENGTH,
  GROK_BOT_EXPORT_PATH,
  RAKAZO_BOT_EXPORT_PATH,
} from "@rakazo/contracts";
import type { AgentImportAssistant } from "@rakazo/core";
import {
  AGENT_IMPORT_ASSISTANTS,
  AGENT_IMPORT_PROMPT,
  agentImportSelection,
  GROK_BOT_EXPORT_PROMPT,
  grokBotExportJson,
} from "@rakazo/core";
import {
  Button,
  CopyTextFallback,
  SectionHeading,
  Spinner,
  Textarea,
  useCopyText,
} from "@rakazo/ui-web";
import { ArrowLeft, Check, Copy, MessagesSquare, X } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useId, useMemo, useState } from "react";
import { useSpaceRpc } from "../../../lib/query/space-rpc";
import { useEventListener } from "../../../lib/use-event-listener";
import { AgentImportPlanReview } from "./agent-import-plan";
import { BotExportPicker } from "./bot-export-picker";
import { useAgentImportSource } from "./use-agent-import-source";

/**
 * What the import comes from: a named assistant, a bot's Export from another Rakazo server or
 * account, or any other assistant that can answer a prompt.
 */
type Origin = AgentImportAssistant["id"] | "rakazo" | "another";

/** One of the bot colours per card, so each origin is told apart at a glance. */
const ORIGIN_COLORS = ["orange", "violet", "cyan", "green", "blue"].map(
  (id) => BOT_COLOR_LIST.find((color) => color.id === id)!.hex,
);

function OriginCard({
  name,
  color,
  icon,
  onClick,
}: {
  name: string;
  color: string;
  icon?: ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex min-w-0 items-center gap-3 rounded-xl border border-border/70 p-3 text-start outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      <span
        aria-hidden
        style={{
          backgroundImage: `linear-gradient(135deg, color-mix(in oklab, ${color} 65%, white), ${color})`,
        }}
        className="grid size-9 shrink-0 place-items-center rounded-lg text-body font-semibold text-white"
      >
        {icon ?? name.charAt(0)}
      </span>
      <span className="truncate text-body text-foreground">{name}</span>
    </button>
  );
}

/**
 * An assistant with no export: copy a prompt to send it, then paste its reply or choose the
 * file it made. The reply is held by the form so it survives a trip to the preview and back.
 */
function PromptReplySteps({
  testId,
  fileTestId,
  send,
  prompt,
  reply,
  onReplyChange,
  accept,
  multiple = false,
  busy,
  locked = false,
  onContinue,
  onFiles,
  onCancelRead,
  children,
}: {
  testId: string;
  fileTestId: string;
  send: ReactNode;
  prompt: string;
  reply: string;
  onReplyChange: (reply: string) => void;
  accept: string;
  multiple?: boolean;
  busy: boolean;
  /** While bots are being created from this reply, it cannot change under them. */
  locked?: boolean;
  onContinue: () => void;
  onFiles: (files: FileList | null) => void;
  onCancelRead: () => void;
  children?: ReactNode;
}) {
  const { t } = useLingui();
  const replyId = useId();
  const [fileInput, setFileInput] = useState<HTMLInputElement | null>(null);
  useEventListener(fileInput, "cancel", onCancelRead);
  // Unmounted while the preview is open, so a copy that fails then never greets the return.
  const [copied, copy, copyFailed, resetCopy] = useCopyText();
  return (
    <section data-testid={testId}>
      <ol className="list-decimal space-y-5 ps-5 text-body text-foreground">
        <li>
          <p>{send}</p>
          {/* The start of the prompt, so it is plain what is being sent; Copy takes all of it. */}
          <div className="relative mt-2 rounded-lg border border-border/60 bg-background">
            <p
              data-testid="agent-import-prompt"
              className="h-24 overflow-hidden whitespace-pre-wrap px-3 py-2 pe-11 text-body-sm text-muted-foreground mask-b-from-40%"
            >
              {prompt}
            </p>
            <Button
              variant="ghost"
              size="icon-sm"
              className="absolute end-1.5 top-1.5"
              aria-label={copied ? t`Copied` : t`Copy prompt`}
              onClick={() => copy(prompt)}
            >
              {copied ? (
                <Check size={16} strokeWidth={1.8} />
              ) : (
                <Copy size={16} strokeWidth={1.8} />
              )}
            </Button>
          </div>
          <CopyTextFallback
            open={copyFailed}
            onOpenChange={resetCopy}
            text={prompt}
            label={t`Copy prompt`}
          />
        </li>
        <li>
          <div className="flex items-center justify-between gap-3">
            <label htmlFor={replyId}>
              <Trans>Paste the reply</Trans>
            </label>
            {/* The other way to hand the reply over, so it sits with the box it replaces. */}
            <Button
              variant="ghost"
              size="sm"
              className="-me-2 text-muted-foreground"
              disabled={busy}
              onClick={() => fileInput?.click()}
            >
              <Trans>Choose file</Trans>
            </Button>
          </div>
          <Textarea
            id={replyId}
            value={reply}
            onChange={(event) => onReplyChange(event.target.value)}
            readOnly={locked}
            rows={6}
            className="mt-2 max-h-64"
          />
          <input
            ref={setFileInput}
            type="file"
            multiple={multiple}
            accept={accept}
            data-testid={fileTestId}
            className="hidden"
            onChange={(event) => {
              onFiles(event.target.files);
              event.target.value = "";
            }}
          />
          <div className="mt-3 flex items-center gap-2">
            <Button disabled={!reply.trim() || busy} onClick={onContinue}>
              <Trans>Continue</Trans>
            </Button>
            {busy ? <Reading /> : null}
          </div>
          {children}
        </li>
      </ol>
    </section>
  );
}

function Reading() {
  const { t } = useLingui();
  return <Spinner className="size-4 text-muted-foreground" aria-label={t`Loading…`} />;
}

/**
 * Import an agent, one step at a time: where it comes from, its files or reply, then what
 * would be imported.
 */
export function AgentImportForm({
  onClose,
  onCreated,
  onCreatingChange,
}: {
  onClose: () => void;
  onCreated: (bot: Bot) => void;
  /** Told while the bot is being created, when leaving would lose track of it. */
  onCreatingChange?: (creating: boolean) => void;
}) {
  const { t } = useLingui();
  const ids = useId();
  const [origin, setOrigin] = useState<Origin | null>(null);
  const [folderInput, setFolderInput] = useState<HTMLInputElement | null>(null);
  const rpc = useSpaceRpc();
  const source = useAgentImportSource();
  const {
    files,
    includeSecrets,
    skillFiles,
    importKey,
    plan,
    setPlan,
    unchecked,
    destinations,
    name,
    description,
    busy,
    setBusy,
    error,
    setError,
    failure,
    pickFolder,
    pickArchive,
    previewDocument,
    pickDocument,
    grokBots,
    grokGroups,
    previewGrokReply,
    previewExport,
    pickGrokFiles,
    rakazoBots,
    pickRakazoFiles,
    exportBatch,
    setExportBatch,
    exportKeys,
    cancelRead,
    stopReading,
    modelUsable,
    ready,
  } = source;
  const [archiveInput, setArchiveInput] = useState<HTMLInputElement | null>(null);
  const [rakazoInput, setRakazoInput] = useState<HTMLInputElement | null>(null);
  useEventListener(folderInput, "cancel", stopReading);
  useEventListener(archiveInput, "cancel", stopReading);
  const grokRows = useMemo(
    () =>
      grokBots.map((bot) => {
        const content = grokBotExportJson(bot);
        return {
          id: content,
          exportId: bot.exportId,
          name: bot.name,
          content,
          workspaceFileCount: bot.workspaceFiles?.length ?? 0,
        };
      }),
    [grokBots],
  );
  const folderRef = useCallback((node: HTMLInputElement | null) => {
    node?.setAttribute("webkitdirectory", "");
    setFolderInput(node);
  }, []);
  const [reply, setReply] = useState("");
  const [grokReply, setGrokReply] = useState("");
  const [creating, setCreatingState] = useState(false);
  // The Rakazo export row a review was opened from.
  const [reviewed, setReviewed] = useState<string | null>(null);
  function setCreating(next: boolean) {
    if (next) setError(null);
    setCreatingState(next);
    onCreatingChange?.(next);
  }
  const assistant = AGENT_IMPORT_ASSISTANTS.find((item) => item.id === origin);
  const assistantName = assistant?.name;

  async function create() {
    if (!plan || !ready || busy) return;
    setCreating(true);
    setBusy(true);
    try {
      const bot = await rpc.bots.importCreate({
        importKey: importKey.current ?? undefined,
        files,
        includeSecrets,
        skillFiles,
        name: name.trim(),
        // The review has no field for it, so an over-long suggestion is cut, never refused.
        description: description.trim().slice(0, BOT_DESCRIPTION_MAX_LENGTH),
        computerMode: "team",
        selection: agentImportSelection(plan, { unchecked, destinations, modelUsable }),
      });
      // Keep the list visible while it has any outstanding imports, groups, or refusals.
      const batchRows = origin === "rakazo" ? rakazoBots : origin === "grok_bot" ? grokRows : [];
      const leftBots = batchRows.some(({ id }) => id !== reviewed && !exportBatch.created.has(id));
      const leftGroups =
        origin === "grok_bot" && grokGroups.length > exportBatch.createdGroups.size;
      const keepOpen =
        origin === "rakazo"
          ? leftBots
          : origin === "grok_bot" && grokGroups.length > 0 && (leftBots || leftGroups);
      if (keepOpen && reviewed && batchRows.some((row) => row.id === reviewed)) {
        setExportBatch((current) => {
          // Created now, so whatever kept it out of the batch no longer holds.
          const reasons = new Map(current.reasons);
          reasons.delete(reviewed);
          return { ...current, created: new Map(current.created).set(reviewed, bot), reasons };
        });
        setPlan(null);
        setCreating(false);
        setBusy(false);
      } else onCreated(bot);
    } catch (err) {
      failure(err, t`Could not create bot`);
      setCreating(false);
      setBusy(false);
    }
  }

  function back() {
    setError(null);
    // From one Bot's review, back to the Bots its export listed.
    if (plan) {
      cancelRead();
      setPlan(null);
    } else {
      stopReading();
      setOrigin(null);
    }
  }

  function step() {
    if (plan) return <AgentImportPlanReview ids={ids} plan={plan} source={source} />;
    if (!origin)
      return (
        <div data-testid="agent-import-choose" className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {AGENT_IMPORT_ASSISTANTS.map((item, index) => (
            <OriginCard
              key={item.id}
              name={item.name}
              color={ORIGIN_COLORS[index % ORIGIN_COLORS.length]!}
              onClick={() => setOrigin(item.id)}
            />
          ))}
          <OriginCard
            name={t`Rakazo`}
            color={ORIGIN_COLORS[AGENT_IMPORT_ASSISTANTS.length]!}
            onClick={() => setOrigin("rakazo")}
          />
          <OriginCard
            name={t`Another assistant`}
            color={ORIGIN_COLORS.at(-1)!}
            icon={<MessagesSquare size={16} strokeWidth={1.8} />}
            onClick={() => setOrigin("another")}
          />
        </div>
      );
    if (assistant?.home) {
      const { home } = assistant;
      return (
        <section data-testid="agent-import-files">
          <p className="text-body text-foreground">
            <Trans>Choose your {home} folder, or a backup of it.</Trans>
          </p>
          <input
            ref={folderRef}
            type="file"
            data-testid="agent-import-folder"
            className="hidden"
            onChange={(event) => {
              void pickFolder(event.target.files);
              event.target.value = "";
            }}
          />
          <input
            ref={setArchiveInput}
            type="file"
            accept=".zip,.tar.gz,.tgz,application/zip,application/gzip"
            data-testid="agent-import-archive"
            className="hidden"
            onChange={(event) => {
              void pickArchive(event.target.files?.[0]);
              event.target.value = "";
            }}
          />
          <div className="mt-3 flex items-center gap-2">
            <Button disabled={busy} onClick={() => folderInput?.click()}>
              <Trans>Choose folder</Trans>
            </Button>
            <Button variant="outline" disabled={busy} onClick={() => archiveInput?.click()}>
              <Trans>Choose backup</Trans>
            </Button>
            {busy ? <Reading /> : null}
          </div>
        </section>
      );
    }
    if (origin === "rakazo")
      return (
        <section data-testid="agent-import-rakazo">
          <input
            ref={setRakazoInput}
            type="file"
            multiple
            accept=".json,.zip,application/json,application/zip"
            data-testid="agent-import-rakazo-file"
            className="hidden"
            onChange={(event) => {
              void pickRakazoFiles(event.target.files);
              event.target.value = "";
            }}
          />
          <div className="flex items-center gap-2">
            <Button
              variant={rakazoBots.length ? "outline" : "default"}
              disabled={busy || creating}
              onClick={() => rakazoInput?.click()}
            >
              <Trans>Choose bot exports</Trans>
            </Button>
            {busy ? <Reading /> : null}
          </div>
          {rakazoBots.length > 0 ? (
            <BotExportPicker
              bots={rakazoBots}
              path={RAKAZO_BOT_EXPORT_PATH}
              batch={exportBatch}
              setBatch={setExportBatch}
              keys={exportKeys}
              busy={busy}
              onReview={(bot) => {
                setReviewed(bot.id);
                void previewExport(bot, RAKAZO_BOT_EXPORT_PATH);
              }}
              onCreatingChange={setCreating}
              onImported={onCreated}
              onError={(err) => failure(err, t`Could not create bots`)}
            />
          ) : null}
        </section>
      );
    if (origin === "another")
      return (
        <PromptReplySteps
          testId="agent-import-another"
          fileTestId="agent-import-document"
          send={<Trans>Send this prompt to your assistant</Trans>}
          prompt={AGENT_IMPORT_PROMPT}
          reply={reply}
          onReplyChange={(reply) => {
            stopReading();
            setReply(reply);
          }}
          accept=".md,text/markdown"
          busy={busy}
          onContinue={() => void previewDocument(reply)}
          onFiles={(list) => void pickDocument(list)}
          onCancelRead={stopReading}
        />
      );
    return (
      <PromptReplySteps
        testId="agent-import-grok"
        fileTestId="agent-import-grok-file"
        send={<Trans>Send this prompt to {assistantName}</Trans>}
        prompt={GROK_BOT_EXPORT_PROMPT}
        reply={grokReply}
        onReplyChange={(reply) => {
          stopReading();
          setGrokReply(reply);
        }}
        accept=".json,.md,.txt,.zip,application/json,text/plain,text/markdown,application/zip"
        multiple
        busy={busy || creating}
        locked={creating}
        onContinue={() => void previewGrokReply(grokReply)}
        onFiles={(list) => void pickGrokFiles(list)}
        onCancelRead={stopReading}
      >
        {grokBots.length > 1 || (grokBots.length === 1 && grokGroups.length > 0) ? (
          <BotExportPicker
            bots={grokRows}
            groups={grokGroups}
            path={GROK_BOT_EXPORT_PATH}
            batch={exportBatch}
            setBatch={setExportBatch}
            keys={exportKeys}
            busy={busy}
            onReview={(bot) => {
              setReviewed(bot.id);
              void previewExport(bot, GROK_BOT_EXPORT_PATH);
            }}
            onCreatingChange={setCreating}
            onImported={onCreated}
            onError={(err) => failure(err, t`Could not create bots`)}
          />
        ) : null}
      </PromptReplySteps>
    );
  }

  return (
    <div data-testid="agent-import" className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1 px-6 pt-5 pb-4">
        {origin ? (
          <Button
            variant="ghost"
            size="icon-sm"
            className="-ms-2"
            aria-label={t`Back`}
            disabled={creating}
            onClick={back}
          >
            <ArrowLeft size={16} strokeWidth={1.8} />
          </Button>
        ) : null}
        <SectionHeading as="h2" variant="title" className="min-w-0 flex-1 truncate">
          {origin === "another" ? (
            <Trans>Another assistant</Trans>
          ) : origin === "rakazo" ? (
            <Trans>Rakazo</Trans>
          ) : (
            (assistantName ?? <Trans>Import an agent</Trans>)
          )}
        </SectionHeading>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t`Close`}
          disabled={creating}
          onClick={() => {
            stopReading();
            onClose();
          }}
        >
          <X size={16} strokeWidth={1.8} />
        </Button>
      </div>
      <div className="rk-scroll min-h-0 flex-1 overflow-y-auto px-6 pb-6">
        {error ? (
          <p
            role="alert"
            data-testid="agent-import-error"
            className="mb-3 text-body-sm text-destructive"
          >
            {error}
          </p>
        ) : null}
        {step()}
      </div>
      {plan ? (
        <div className="flex justify-end border-t border-border/60 px-6 py-4">
          <Button disabled={!ready || busy} onClick={() => void create()}>
            {busy ? <Trans>Creating…</Trans> : <Trans>Create</Trans>}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
