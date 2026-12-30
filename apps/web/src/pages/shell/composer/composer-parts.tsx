import { useLingui } from "@lingui/react/macro";
import type { AgentSkillCatalogEntry } from "@rakazo/contracts";
import type { ComposerMention, SLASH_ACTIONS, SlashActionId } from "@rakazo/core";
import { mentionChipKey, truncateSlashDescription } from "@rakazo/core";
import { Button, Dialog, DialogContent, DialogTitle, DialogTrigger } from "@rakazo/ui-web";
import {
  Activity,
  ArrowUp,
  AudioLines,
  Box,
  MessagesSquare,
  Paperclip,
  Plus,
  Settings,
  Square,
  X,
} from "lucide-react";
import type { CSSProperties, KeyboardEvent, ReactNode, RefObject } from "react";
import { useEffect, useRef, useState } from "react";
import { IconTooltip } from "../../../components/IconTooltip";
import { attachmentPickerAccept } from "../../../lib/composer/attachment-picker-accept";
import type { PendingAttachment } from "../chat/chat-shared";
import { hasOpenDismissOverlay } from "../shell-shortcuts";
import { MentionOptionIcon, slashActionLabel } from "./composer-mentions";
import type { useHoldToTalk } from "./hold-to-talk";
import { HoldToTalkControls } from "./hold-to-talk";

/**
 * Grid placement for the composer bar. Expanded, the field takes the top row; one line, it sits
 * between attach and the actions. A narrow pane (container `composer`) can't fit the model picker
 * beside the field, so with a picker it takes the two-row layout too.
 */
export function composerGrid(expanded: boolean, docked: boolean, hasModelPicker: boolean) {
  if (expanded)
    return {
      bar: "grid-cols-[auto_minmax(0,1fr)_minmax(0,max-content)] gap-2 pb-[9px] pt-3",
      secondRow: "row-start-2",
      field: "col-span-3 row-start-1 px-1.5",
    };
  const padding = docked ? "gap-x-3 py-[5px] ps-2 pe-2" : "gap-x-3.5 py-[9px]";
  const bar = `grid-cols-[auto_minmax(min(8rem,25%),1fr)_minmax(0,max-content)] ${padding}`;
  if (!hasModelPicker) return { bar, secondRow: "", field: "col-start-2" };
  return {
    bar: `${bar} @max-[22rem]/composer:grid-cols-[auto_minmax(0,1fr)_minmax(0,max-content)] @max-[22rem]/composer:gap-x-2 @max-[22rem]/composer:gap-y-2 @max-[22rem]/composer:pt-3`,
    secondRow: "@max-[22rem]/composer:row-start-2",
    field:
      "col-start-2 @max-[22rem]/composer:col-span-3 @max-[22rem]/composer:col-start-1 @max-[22rem]/composer:row-start-1 @max-[22rem]/composer:px-1.5",
  };
}

function AttachmentImageThumb({
  url,
  file,
  onError,
}: {
  url: string;
  file: File;
  onError: () => void;
}) {
  const { t } = useLingui();
  return (
    <Dialog>
      <DialogTrigger
        aria-label={t`Preview ${file.name}`}
        className="block shrink-0 cursor-zoom-in overflow-hidden rounded-xl border border-border focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <img src={url} alt="" onError={onError} className="size-14 object-cover" />
      </DialogTrigger>
      <DialogContent size="2xl" className="h-auto w-fit min-w-24 p-4 pt-14">
        <DialogTitle className="sr-only">{file.name}</DialogTitle>
        <img
          src={url}
          alt={file.name}
          className="max-h-[calc(100dvh-6rem)] max-w-full self-center pointer-fine:max-h-[calc(100dvh-9.5rem)] rounded-md object-contain"
        />
      </DialogContent>
    </Dialog>
  );
}

function PendingAttachmentChip({
  attachment,
  onRemove,
}: {
  attachment: PendingAttachment;
  onRemove: (attachment: PendingAttachment) => void;
}) {
  const { t } = useLingui();
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const previewUrl = attachment.previewUrl;
  if (previewUrl && failedUrl !== previewUrl) {
    return (
      <div className="relative">
        <AttachmentImageThumb
          url={previewUrl}
          file={attachment.file}
          onError={() => setFailedUrl(previewUrl)}
        />
        {attachment.sending ? null : (
          <button
            type="button"
            aria-label={t`Remove ${attachment.file.name}`}
            onClick={() => onRemove(attachment)}
            className="absolute -end-2 -top-2 grid size-6 place-items-center rounded-full border border-border bg-card text-muted-foreground shadow-xs hover:text-foreground"
          >
            <X size={12} strokeWidth={2} />
          </button>
        )}
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2 rounded-full border border-border bg-muted px-3 py-1.5 text-body-sm text-foreground/75">
      <Paperclip size={14} strokeWidth={1.8} />
      <span className="max-w-[180px] truncate" dir="auto">
        {attachment.file.name}
      </span>
      {attachment.sending ? null : (
        <button
          type="button"
          aria-label={t`Remove ${attachment.file.name}`}
          onClick={() => onRemove(attachment)}
          className="text-muted-foreground hover:text-foreground"
        >
          <X size={13} strokeWidth={2} />
        </button>
      )}
    </div>
  );
}

/** The files waiting to go with the next message, each with its remove button until it is sending. */
export function PendingAttachmentChips({
  attachments,
  onRemove,
}: {
  attachments: PendingAttachment[];
  onRemove: (attachment: PendingAttachment) => void;
}) {
  if (!attachments.length) return null;
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2">
      {attachments.map((attachment) => (
        <PendingAttachmentChip key={attachment.id} attachment={attachment} onRemove={onRemove} />
      ))}
    </div>
  );
}

/** The `@` list; the message field keeps focus and points at the highlighted option. */
export function MentionPicker({
  listboxId,
  options,
  activeIndex,
  onPick,
  onHighlight,
}: {
  listboxId: string;
  options: ComposerMention[];
  activeIndex: number;
  onPick: (mention: ComposerMention) => void;
  onHighlight: (mention: ComposerMention) => void;
}) {
  const { t } = useLingui();
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const active = listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    active?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex, options.length]);
  // Options sharing a name are told apart by their kind and visible subtitle. Bot and group
  // subtitles already name their kind; routine and connector subtitles do not.
  const nameCounts = new Map<string, number>();
  for (const { name } of options) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  const disambiguationLabels: Partial<Record<ComposerMention["kind"], string>> = {
    routine: t`Routine`,
    connector: t`Connector`,
  };
  const kindBadges: Partial<Record<ComposerMention["kind"], string>> = {
    person: t`Person`,
    bot: t`Bot`,
    connector: t`Connector`,
    group: t`Group`,
    routine: t`Routine`,
  };
  return (
    <div
      ref={listRef}
      id={listboxId}
      role="listbox"
      aria-label={t`Mentions`}
      data-testid="mention-picker"
      className="mb-2 max-h-80 overflow-y-auto rounded-[14px] border border-border bg-popover p-1.5 shadow-sm animate-in fade-in-0 slide-in-from-bottom-1 duration-150 motion-reduce:animate-none"
    >
      {options.map((mention, index) => {
        const optionId = `${listboxId}-option-${index}`;
        const highlighted = index === activeIndex;
        const details =
          (nameCounts.get(mention.name) ?? 0) > 1
            ? [disambiguationLabels[mention.kind], mention.subtitle].filter(Boolean).join(", ")
            : "";
        const inlineDetail =
          mention.kind === "connector"
            ? mention.authStatus === "needs_auth"
              ? t`Needs auth`
              : mention.authStatus === "connected"
                ? t`Connected`
                : mention.subtitle
            : mention.kind === "person" || mention.kind === "routine" || mention.kind === "everyone"
              ? mention.subtitle
              : undefined;
        const badge = kindBadges[mention.kind];
        return (
          <button
            id={optionId}
            key={mentionChipKey(mention)}
            type="button"
            role="option"
            aria-selected={highlighted}
            aria-label={details ? t`@${mention.name}, ${details}` : t`@${mention.name}`}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onPick(mention)}
            // Opening the list under a stationary pointer must not steal the keyboard highlight.
            onMouseMove={() => onHighlight(mention)}
            className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-start hover:bg-accent ${
              highlighted ? "bg-accent" : ""
            }`}
          >
            <MentionOptionIcon mention={mention} />
            <span className="flex min-w-0 flex-1 items-baseline gap-2">
              <span dir="auto" className="truncate text-body text-foreground">
                {mention.name}
              </span>
              {inlineDetail ? (
                <span
                  dir="auto"
                  className={`truncate text-body-sm text-muted-foreground ${
                    mention.kind === "connector" ? "shrink-0" : ""
                  }`}
                >
                  {inlineDetail}
                </span>
              ) : null}
            </span>
            {badge ? (
              <span className="shrink-0 text-body-sm text-muted-foreground">{badge}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

/** The `/` list: skills to attach, then actions to run. */
export function SlashPicker({
  listboxId,
  activeIndex,
  onHighlight,
  skills,
  actions,
  onSkill,
  onAction,
}: {
  listboxId: string;
  activeIndex: number;
  onHighlight: (key: string) => void;
  skills: AgentSkillCatalogEntry[];
  actions: ReadonlyArray<(typeof SLASH_ACTIONS)[number]>;
  onSkill: (skill: AgentSkillCatalogEntry) => void;
  onAction: (action: SlashActionId) => void;
}) {
  const { t } = useLingui();
  return (
    <div
      id={listboxId}
      role="listbox"
      aria-label={t`Command menu`}
      data-testid="slash-picker"
      className="mb-2 overflow-hidden rounded-[14px] border border-border bg-muted"
    >
      {skills.map((skill, index) => (
        <button
          id={`${listboxId}-option-${index}`}
          key={skill.id}
          type="button"
          role="option"
          aria-selected={index === activeIndex}
          aria-label={t`Skill ${skill.name}`}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onSkill(skill)}
          onMouseMove={() => onHighlight(`skill:${skill.id}`)}
          className={`flex w-full items-center gap-3 px-4 py-2.5 text-start hover:bg-accent ${
            index === activeIndex ? "bg-accent" : ""
          }`}
        >
          <Box size={16} strokeWidth={1.7} className="shrink-0 text-muted-foreground" />
          <span className="min-w-0">
            <span dir="auto" className="block text-body text-foreground">
              {skill.name}
            </span>
            <span dir="auto" className="block truncate text-body-sm text-muted-foreground">
              {truncateSlashDescription(skill.description)}
            </span>
          </span>
        </button>
      ))}
      {actions.map((action, actionIndex) => {
        const Icon =
          action.id === "diagnose"
            ? Activity
            : action.id === "side-chat"
              ? MessagesSquare
              : Settings;
        const label = slashActionLabel(action.id);
        const index = skills.length + actionIndex;
        return (
          <button
            id={`${listboxId}-option-${index}`}
            key={action.id}
            type="button"
            role="option"
            aria-selected={index === activeIndex}
            aria-label={label}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onAction(action.id)}
            onMouseMove={() => onHighlight(`action:${action.id}`)}
            className={`flex w-full items-center gap-3 px-4 py-2.5 text-start hover:bg-accent ${
              index === activeIndex ? "bg-accent" : ""
            }`}
          >
            <Icon size={16} strokeWidth={1.7} className="shrink-0 text-muted-foreground" />
            <span className="text-body text-foreground">{label}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Escape on its own: not repeated, ending an IME composition, or with a modifier. */
function isBareEscape(event: KeyboardEvent) {
  return (
    event.key === "Escape" &&
    !event.repeat &&
    !event.nativeEvent.isComposing &&
    event.keyCode !== 229 &&
    !event.shiftKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey
  );
}

/** Handles bare Escape in the composer: stop an active run before dismissing the side panel. */
export function handleComposerEscape(
  event: KeyboardEvent,
  {
    pickKeys,
    running,
    stopping,
    recordingLocked,
    onStop,
    onDismissPanel,
  }: {
    pickKeys: string | undefined;
    running: boolean;
    stopping: boolean;
    recordingLocked: boolean;
    onStop: () => Promise<void>;
    onDismissPanel?: () => boolean;
  },
) {
  if (
    !isBareEscape(event) ||
    event.defaultPrevented ||
    pickKeys !== undefined ||
    hasOpenDismissOverlay()
  )
    return;
  if (running && !stopping && !recordingLocked) {
    event.preventDefault();
    void onStop();
    return;
  }
  if (!recordingLocked && onDismissPanel?.()) event.preventDefault();
}

export function LargePasteActions({
  visible,
  disabled,
  onAttach,
  onKeep,
}: {
  visible: boolean;
  disabled?: boolean;
  onAttach: () => void;
  onKeep: () => void;
}) {
  const { t } = useLingui();
  return (
    <>
      <span className="sr-only" role="status">
        {visible ? t`Large text pasted inline` : ""}
      </span>
      {visible ? (
        <fieldset className="mb-2 flex items-center gap-1" aria-label={t`Large paste`}>
          <Button variant="ghost" size="sm" disabled={disabled} onClick={onAttach}>
            {t`Attach as file`}
          </Button>
          <Button variant="ghost" size="sm" onClick={onKeep}>
            {t`Keep inline`}
          </Button>
        </fieldset>
      ) : null}
    </>
  );
}

const ATTACHMENT_ACCEPT = attachmentPickerAccept(navigator.userAgent);

export function ComposerAttach({
  attachRef,
  secondRow,
  disabled,
  fileInputRef,
  onPick,
  leading,
}: {
  attachRef: RefObject<HTMLElement | null>;
  secondRow: string;
  disabled?: boolean;
  fileInputRef?: RefObject<HTMLInputElement | null>;
  onPick: (files: FileList | null) => void;
  leading?: ReactNode;
}) {
  const { t } = useLingui();
  return (
    <>
      {fileInputRef ? (
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={ATTACHMENT_ACCEPT}
          className="hidden"
          onChange={(event) => onPick(event.target.files)}
        />
      ) : null}
      <span ref={attachRef} className={`col-start-1 flex shrink-0 ${secondRow}`}>
        {leading ?? (
          <Button
            variant="ghost"
            size="icon"
            aria-label={t`Attach file`}
            disabled={disabled}
            onClick={() => fileInputRef?.current?.click()}
            className="shrink-0 rounded-full border border-border bg-muted text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <Plus size={16} strokeWidth={2} />
          </Button>
        )}
      </span>
    </>
  );
}

/** Dictation sits beside the primary action. Stop stays separate while a reply runs. */
export function ComposerActions({
  actionsRef,
  secondRow,
  talk,
  running,
  showTalk,
  voiceCall,
  talkDisabled,
  sendDisabled,
  sending,
  stopping,
  sendColors,
  modelPicker,
  onSend,
  onStop,
}: {
  actionsRef: RefObject<HTMLDivElement | null>;
  /** `composerGrid(...).secondRow`. */
  secondRow: string;
  talk: ReturnType<typeof useHoldToTalk>;
  running: boolean;
  voiceCall?: { open: () => void; ready: boolean; loading?: boolean; active: boolean };
  showTalk: boolean | "voice";
  talkDisabled: boolean;
  sendDisabled: boolean | undefined;
  sending: boolean;
  stopping: boolean;
  /** The bot's color, as your messages to it wear it; the send button matches them. */
  sendColors?: { background: string; foreground: string };
  modelPicker?: ReactNode;
  onSend: () => void;
  onStop: () => void;
}) {
  const { t } = useLingui();
  // The same chat-user colors your bubbles in this chat wear (set the same way in the transcript).
  const sendStyle = sendColors
    ? ({
        "--chat-user": sendColors.background,
        "--chat-user-foreground": sendColors.foreground,
      } as CSSProperties)
    : undefined;
  const callLabel = voiceCall?.active ? t`Open call` : t`Start voice chat`;
  const sendClassName = `shrink-0 rounded-full transition-transform active:scale-95 disabled:bg-primary-disabled disabled:text-foreground/30 disabled:opacity-100 ${sendColors ? "bg-chat-user text-chat-user-foreground hover:bg-chat-user/90" : ""}`;
  const voice = showTalk === "voice" && !talkDisabled;
  const sendButton = (
    <Button
      size="icon"
      aria-label={voice ? t`Talk hands-free` : t`Send`}
      disabled={voice ? false : sendDisabled}
      onClick={voice ? talk.startHandsFree : onSend}
      style={sendStyle}
      className={sendClassName}
    >
      {voice ? <AudioLines size={16} strokeWidth={2.2} /> : <ArrowUp size={16} strokeWidth={2.2} />}
    </Button>
  );
  return (
    <div
      ref={actionsRef}
      className={`col-start-3 flex min-w-0 max-w-full items-center gap-2 justify-self-end ${secondRow}`}
    >
      {talk.recording?.locked ? null : modelPicker}
      {talk.recording?.locked ? (
        <HoldToTalkControls talk={talk} />
      ) : (
        <>
          {showTalk ? <HoldToTalkControls talk={talk} disabled={talkDisabled} /> : null}
          {voiceCall ? (
            <IconTooltip label={callLabel}>
              <Button
                size="icon"
                aria-label={callLabel}
                data-testid="call-button"
                data-voice-ready={voiceCall.ready ? "" : undefined}
                disabled={
                  voiceCall.loading ||
                  sending ||
                  stopping ||
                  Boolean(talk.recording) ||
                  talk.transcribing
                }
                onClick={voiceCall.open}
                style={sendStyle}
                className={sendClassName}
              >
                <AudioLines className="size-[18px]" strokeWidth={2.4} />
              </Button>
            </IconTooltip>
          ) : (
            sendButton
          )}
          {running ? (
            <Button
              variant="outline"
              size="icon"
              aria-label={t`Stop`}
              disabled={stopping}
              onClick={onStop}
              className="rounded-full border border-border bg-muted text-foreground/80 shadow-sm transition-colors hover:bg-accent hover:text-foreground"
            >
              <Square size={11} strokeWidth={0} fill="currentColor" />
            </Button>
          ) : null}
        </>
      )}
    </div>
  );
}
