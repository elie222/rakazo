import { i18n } from "@lingui/core";
import { Trans, useLingui } from "@lingui/react/macro";
import type { MessageReaction, ThreadMessage } from "@rakazo/contracts";
import { canReactToThreadMessage, MESSAGE_REACTIONS } from "@rakazo/contracts";
import {
  canMarkMessageUnread,
  canPinMessage,
  copyableMessageText,
  formatTimeSeparator,
  replyPageBlocks,
  skippableMessageImages,
} from "@rakazo/core";
import { imageSkipActionLabel, imageSkipFailedLabel } from "@rakazo/i18n/image-skip";
import { replyPageDescription } from "@rakazo/i18n/page-review";
import {
  CopyTextFallback,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
  useCopyText,
} from "@rakazo/ui-web";
import {
  Check,
  Code,
  Copy,
  FilePlus2,
  Hash,
  ImageOff,
  MessageSquareDot,
  MoreHorizontal,
  Pin,
  PinOff,
  Reply,
  Smile,
  Square,
  Volume2,
} from "lucide-react";
import { memo, useState } from "react";
import { ConfirmDialog } from "../../../components/ConfirmDialog";
import { MessageHoverMetadata } from "../../../components/messages/MessageHoverMetadata";
import type { ArtifactTarget } from "../../../lib/pages/artifact-open";
import { useOpenPage } from "../../../lib/pages/pages";
import { useSave } from "../../../lib/query/query";
import { useMessagePins } from "./message-pins";

type MessageHoverActionsProps = {
  contextMenu?: { getBoundingClientRect: () => DOMRect; close: () => void } | null;
  markdown?: { original: boolean; toggle: () => void };
  message: ThreadMessage;
  side: "start" | "end";
  /** Names whose message this is, when the chat names speakers. */
  speakerName?: string;
  onReply: (message: ThreadMessage) => void;
  onMarkUnread?: (message: ThreadMessage) => void;
  markedUnread?: boolean;
  pageTarget?: ArtifactTarget;
  skipImageTarget?: ArtifactTarget;
  onReact: (message: ThreadMessage, reaction: MessageReaction) => Promise<void>;
  speech?: { speaking: boolean; disabled: boolean; onSpeak: () => void };
};

export const MessageHoverActions = memo(function MessageHoverActions(
  props: MessageHoverActionsProps,
) {
  const { message, skipImageTarget } = props;
  const images = skippableMessageImages(message, Boolean(skipImageTarget));
  return skipImageTarget && images.length ? (
    <MessageHoverActionsWithSkip {...props} target={skipImageTarget} images={images} />
  ) : (
    <MessageActions {...props} />
  );
});

function MessageHoverActionsWithSkip({
  target,
  images,
  ...props
}: MessageHoverActionsProps & {
  target: ArtifactTarget;
  images: ReturnType<typeof skippableMessageImages>;
}) {
  const save = useSave({
    save: (artifactId: string, rpc) =>
      rpc.threads.skipImage({ ...target, messageId: props.message.id, artifactId }),
    failed: imageSkipFailedLabel(),
  });
  return <MessageActions {...props} skipImage={{ ...save, images }} />;
}

function PinMessageMenuItem({ message }: { message: ThreadMessage }) {
  const messagePins = useMessagePins();
  const pinned = messagePins?.ids.has(message.id) ?? false;
  if (!messagePins?.setPin || (!pinned && !canPinMessage(message))) return null;
  return (
    <DropdownMenuItem
      onClick={() => messagePins.setPin?.({ messageId: message.id, pinned: !pinned })}
    >
      {pinned ? <PinOff size={14} /> : <Pin size={14} />}
      {pinned ? <Trans>Unpin message</Trans> : <Trans>Pin message</Trans>}
    </DropdownMenuItem>
  );
}

function ReplyPageDialog({
  message,
  target,
  close,
}: {
  message: ThreadMessage;
  target: ArtifactTarget;
  close: () => void;
}) {
  const { t } = useLingui();
  const openPage = useOpenPage();
  const save = useSave({
    save: (_, rpc) => rpc.threads.createReplyPage({ ...target, messageId: message.id }),
    onSaved: ({ pageId }) => {
      close();
      openPage(pageId, { share: true });
    },
    failed: t`Could not create page`,
  });
  return (
    <ConfirmDialog
      title={t`Create a private page?`}
      description={replyPageDescription(message.blocks.some((block) => block.kind === "chart"))}
      confirmLabel={t`Create page`}
      variant="default"
      busy={save.pending}
      onCancel={close}
      onConfirm={() => save.run()}
    />
  );
}

function MessageActions({
  contextMenu,
  markdown,
  pageTarget,
  message,
  side,
  speakerName,
  onReply,
  onMarkUnread,
  markedUnread = false,
  skipImage,
  onReact,
  speech,
}: MessageHoverActionsProps & {
  skipImage?: {
    run: (artifactId: string) => void;
    pending: boolean;
    images: ReturnType<typeof skippableMessageImages>;
  };
}) {
  const { t } = useLingui();
  const [copiedNow, copy, copyFailed, resetCopy, copyFailedText] = useCopyText();
  // The text the last successful copy put on the clipboard: a message that changes during the
  // confirmation no longer shows as copied.
  const [copiedText, setCopiedText] = useState("");
  const [sharing, setSharing] = useState(false);
  const [triggerOpen, setTriggerOpen] = useState(false);
  const moreOpen = triggerOpen || Boolean(contextMenu);
  function setMoreOpen(open: boolean) {
    setTriggerOpen(open);
    if (!open) contextMenu?.close();
  }
  const [reactionsOpen, setReactionsOpen] = useState(false);

  const when = formatTimeSeparator(message.createdAt, i18n.locale || "en", {
    today: t`Today`,
    yesterday: t`Yesterday`,
  });
  let groupLabel = t`Message actions`;
  if (speakerName && when) groupLabel = t`Message actions, ${speakerName}, ${when}`;
  else if (speakerName) groupLabel = t`Message actions, ${speakerName}`;
  else if (when) groupLabel = t`Message actions, ${when}`;
  const copied =
    copiedNow && (copiedText === copyableMessageText(message) || copiedText === message.id);

  function copyMessage() {
    const text = copyableMessageText(message);
    if (!text) return;
    void copy(text).then((ok) => {
      if (ok) setCopiedText(text);
    });
  }

  function copyMessageId() {
    void copy(message.id).then((ok) => {
      if (ok) setCopiedText(message.id);
    });
  }

  const iconButtonClass =
    "grid h-11 w-11 place-items-center text-muted-foreground transition-colors hover:text-foreground [@media(hover:hover)_and_(pointer:fine)]:h-7 [@media(hover:hover)_and_(pointer:fine)]:w-7";

  return (
    <MessageHoverMetadata
      pinned={moreOpen || reactionsOpen || copied || Boolean(speech?.speaking)}
      side={side}
    >
      {/* biome-ignore lint/a11y/useSemanticElements: a fieldset brings form styling the rail does not want */}
      <div
        data-testid="message-hover-actions"
        role="group"
        aria-label={groupLabel}
        className="flex items-center gap-0.5"
      >
        {canReactToThreadMessage(message) ? (
          <Popover open={reactionsOpen} onOpenChange={setReactionsOpen}>
            <PopoverTrigger aria-label={t`React`} className={iconButtonClass}>
              <Smile size={15} strokeWidth={1.7} />
            </PopoverTrigger>
            <PopoverContent
              align={side === "end" ? "start" : "end"}
              className="w-auto flex-row gap-0 rounded-2xl p-1.5"
              aria-label={t`Reactions`}
            >
              {reactionsOpen
                ? MESSAGE_REACTIONS.map((emoji) => (
                    <button
                      key={emoji}
                      type="button"
                      aria-label={emoji}
                      className="grid h-11 w-11 place-items-center rounded-xl text-heading1 hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                      onClick={() => {
                        setReactionsOpen(false);
                        void onReact(message, emoji);
                      }}
                    >
                      {emoji}
                    </button>
                  ))
                : null}
            </PopoverContent>
          </Popover>
        ) : null}
        {speech?.speaking ? (
          <button
            type="button"
            aria-label={t`Stop reading aloud`}
            onClick={speech.onSpeak}
            className={iconButtonClass}
          >
            <Square size={13} strokeWidth={1.7} />
          </button>
        ) : null}
        <button
          type="button"
          aria-label={t`Reply`}
          onClick={() => onReply(message)}
          className={iconButtonClass}
        >
          <Reply size={15} strokeWidth={1.7} />
        </button>
        <DropdownMenu open={moreOpen} onOpenChange={setMoreOpen}>
          <DropdownMenuTrigger aria-label={t`More`} className={iconButtonClass}>
            {copied ? (
              <Check size={15} strokeWidth={1.7} />
            ) : (
              <MoreHorizontal size={15} strokeWidth={1.7} />
            )}
          </DropdownMenuTrigger>
          <DropdownMenuContent
            anchor={contextMenu}
            align={contextMenu || side === "end" ? "start" : "end"}
            className="w-auto"
          >
            {moreOpen ? (
              <>
                {onMarkUnread && canMarkMessageUnread(message) && !markedUnread ? (
                  <DropdownMenuItem
                    onClick={() => {
                      setMoreOpen(false);
                      onMarkUnread(message);
                    }}
                  >
                    <MessageSquareDot size={14} strokeWidth={1.7} />
                    <Trans>Mark as unread</Trans>
                  </DropdownMenuItem>
                ) : null}
                <PinMessageMenuItem message={message} />
                {skipImage
                  ? skipImage.images.map((image) => (
                      <DropdownMenuItem
                        key={image.artifactId}
                        disabled={skipImage.pending}
                        onClick={() => skipImage.run(image.artifactId)}
                      >
                        <ImageOff size={14} />
                        {imageSkipActionLabel(image.name)}
                      </DropdownMenuItem>
                    ))
                  : null}
                {pageTarget && replyPageBlocks(message).length > 0 ? (
                  <DropdownMenuItem onClick={() => setSharing(true)}>
                    <FilePlus2 size={14} strokeWidth={1.7} />
                    <Trans>Share as page</Trans>
                  </DropdownMenuItem>
                ) : null}
                {markdown ? (
                  <DropdownMenuItem onClick={markdown.toggle}>
                    <Code size={14} strokeWidth={1.7} />
                    {markdown.original ? t`Show formatted` : t`Show original`}
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem onClick={copyMessage}>
                  <Copy size={14} strokeWidth={1.7} />
                  <Trans>Copy message</Trans>
                </DropdownMenuItem>
                {canMarkMessageUnread(message) ? (
                  <DropdownMenuItem onClick={copyMessageId}>
                    <Hash size={14} strokeWidth={1.7} />
                    <Trans>Copy id</Trans>
                  </DropdownMenuItem>
                ) : null}
                {speech && !speech.speaking ? (
                  <DropdownMenuItem
                    disabled={speech.disabled}
                    onClick={() => {
                      setMoreOpen(false);
                      speech.onSpeak();
                    }}
                  >
                    <Volume2 size={14} strokeWidth={1.7} />
                    <Trans>Read aloud</Trans>
                  </DropdownMenuItem>
                ) : null}
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
        <span role="status" className="sr-only">
          {copied ? t`Copied` : null}
        </span>
      </div>
      {sharing && pageTarget ? (
        <ReplyPageDialog message={message} target={pageTarget} close={() => setSharing(false)} />
      ) : null}
      <CopyTextFallback
        open={copyFailed}
        onOpenChange={resetCopy}
        text={copyFailedText}
        label={t`Copy`}
      />
    </MessageHoverMetadata>
  );
}
