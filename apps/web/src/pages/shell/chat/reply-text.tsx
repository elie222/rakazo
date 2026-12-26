import { useReplyBubbles } from "@rakazo/chat-ui/reply-bubbles";
import type { ChatMarkdownProps } from "@rakazo/chat-ui/web";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type { MessageBlock } from "@rakazo/contracts";
import { cn } from "@rakazo/ui-web";
import { ChatBubble } from "../../../components/messages/ChatBubble";

type ReplyBlock = Extract<MessageBlock, { kind: "text" | "progress" }>;

function isText(block: MessageBlock | undefined): block is ReplyBlock {
  return block?.kind === "text" || block?.kind === "progress";
}

/** Only the first text after a visible card draws the run. Hidden tool steps leave no gap. */
export function replyTextRun(blocks: readonly MessageBlock[], index: number, split: boolean) {
  const first = blocks[index];
  if (!isText(first) || (split && isText(blocks[index - 1]))) return null;
  const run = [first];
  if (!split) return run;
  for (let i = index + 1; i < blocks.length; i++) {
    const block = blocks[i];
    if (!isText(block)) break;
    run.push(block);
  }
  return run;
}

export function ReplyText({
  blocks,
  split,
  quoteMessageId,
  ...markdown
}: Pick<ChatMarkdownProps, "renderMention" | "onOpenPage"> & {
  blocks: ReplyBlock[];
  split: boolean;
  quoteMessageId?: string;
}) {
  const streaming = blocks.at(-1)?.kind === "progress";
  const text = blocks.length === 1 ? blocks[0]!.text : blocks.map((block) => block.text).join("\n");
  const bubbles = useReplyBubbles(text, split, streaming);
  // The server validates a quote against one original Markdown block. A bubble can
  // straddle two blocks, and a block can span several bubbles.
  let part = 0;
  let offset = 0;
  function content(start: number, source: string, live: boolean) {
    if (blocks.length === 1) {
      return (
        <ChatMarkdown {...markdown} streaming={live}>
          {source}
        </ChatMarkdown>
      );
    }
    const nodes = [];
    const end = start + source.length;
    while (part < blocks.length && offset < end) {
      const block = blocks[part]!;
      const next = offset + block.text.length;
      const body = text.slice(Math.max(offset, start), Math.min(next, end));
      if (body) {
        nodes.push(
          <div key={part} data-quote-part={part}>
            <ChatMarkdown {...markdown} streaming={live && part === blocks.length - 1}>
              {body}
            </ChatMarkdown>
          </div>,
        );
      }
      if (next > end) break;
      offset = next + 1;
      part++;
    }
    return nodes;
  }
  if (!bubbles) {
    return (
      <ChatBubble speaker="bot" quoteMessageId={quoteMessageId} className="space-y-2.5">
        {content(0, text, streaming)}
      </ChatBubble>
    );
  }
  return (
    <div data-quote-message-id={quoteMessageId} className="flex min-w-0 flex-col items-start gap-1">
      {bubbles.map(({ key, source, start }, index) => (
        <ChatBubble
          key={key}
          speaker="bot"
          className={cn(
            "space-y-2.5",
            index > 0 && "rounded-tl-md rtl:rounded-tl-2xl rtl:rounded-tr-md",
            index < bubbles.length - 1 && "rounded-bl-md rtl:rounded-bl-2xl rtl:rounded-br-md",
          )}
        >
          {content(start, source, streaming && index === bubbles.length - 1)}
        </ChatBubble>
      ))}
    </div>
  );
}
