import { artifactPreviewKind, MessageBlock } from "@rakazo/contracts";
import { skippableMessageImages } from "@rakazo/core/attachment-mime";
import type { LiveThreadMessage } from "@rakazo/core/live-thread";
import {
  activeThreadRuns,
  isActive,
  liveActivityLine,
  threadWindowMessages,
} from "@rakazo/core/live-thread";
import { newestPageCards, pageCardSuperseded } from "@rakazo/core/page-links";
import { speakable, speechFromBlocks } from "@rakazo/core/speech-text";
import {
  answerableAskMessageIds,
  blocksWithoutQuoteComments,
  canPinMessage,
  canReactToThreadMessage,
  canRetryRun,
  copyableMessageText,
  dismissableAskMessageIds,
  foldPeerReplies,
  formatFileSize,
  isPageOriginReply,
  isRunWorking,
  jumpTargetId,
  messageAuthorName,
  normalizeRunError,
  peerExchangeLines,
  previewMessageText,
  projectMessageReactions,
  quotableTextBlocks,
  replyAttachment,
  replyLabel,
  replyLineLabel,
  separateAskAnswers,
} from "@rakazo/core/thread-cards";
import { isRetiredImportSetup } from "@rakazo/core/tool-activity";
import type { Result } from "../../app.contract.d.ts";
import { botAvatar, NO_AVATAR } from "../bots/avatar.ts";
import { toolQuestionRow } from "./ask-forms.ts";
import { askRow, choiceRow } from "./ask-rows.ts";
import { pictureAt } from "./attachments.ts";
import type { CardRow } from "./card-rows.ts";
import {
  CLOSE_CHOICE,
  cloudRow,
  computerCardBot,
  computerRow,
  connectRow,
  draftRow,
  eventLine,
  helperRow,
  helperStoppable,
  peerRow,
  serverRow,
  setupRow,
  undoRow,
} from "./card-rows.ts";
import { flattenLists } from "./markdown-lists.ts";
import { splitTables } from "./markdown-tables.ts";
import { productCards } from "./product-cards.ts";
import { stepsRow } from "./steps-rows.ts";
import type { OpenThread } from "./thread-store.ts";

type Thread = Result<"thread">;
type Row = Thread["rows"][number];

const DAY_MS = 86_400_000;

/** A row with nothing on it but what every row has. */
export function blankRow(id: string, kind: string, at: number): Row {
  return {
    id,
    kind,
    text: "",
    at,
    detail: "",
    code: false,
    note: "",
    state: "",
    options: [],
    fields: [],
    receipt: null,
    steps: [],
    mine: false,
    src: "",
    avatar: NO_AVATAR,
    table: [],
    products: { id: "", photoSet: "", items: [] },
    messageId: "",
    sideAnchor: "",
    reactable: false,
    pinnable: false,
    spoken: "",
    voiceBotId: "",
    copy: "",
    reply: "",
    quotes: [],
    quoteSource: "",
    reactions: [],
    artifactId: "",
    artifactVersion: 0,
    skipModel: false,
    imageSkips: [],
    video: false,
    body: "",
    link: "",
    computerBotId: "",
    webhookBotId: "",
  };
}

/** A block's row id, which also says where its block is: `<message id>#<block index>`. */
export function blockRowId(messageId: string, index: number): string {
  return `${messageId}#${index}`;
}

/** The message and block a row id names. */
export function rowBlock(rowId: string): { messageId: string; index: number } {
  const split = rowId.lastIndexOf("#");
  return { messageId: rowId.slice(0, split), index: Number(rowId.slice(split + 1)) };
}

type Reading = {
  answerable: ReadonlySet<string>;
  waitingComputerRuns: ReadonlySet<string>;
  answerableComputerRuns: ReadonlySet<string>;
  /** Messages whose request for something protected this person may turn down. */
  dismissable: ReadonlySet<string>;
  /** Asks whose typed answer is already in the transcript as the person's own message. */
  answerShown: ReadonlyMap<string, ReadonlySet<MessageBlock>>;
  /** Each page's newest card in the chat, so an older one says it was updated below. */
  newestPages: ReadonlyMap<string, string>;
  /** What a card's own press settled, by row. */
  settled: ReadonlyMap<string, string>;
  showToolActivity: boolean;
  revealedToolMessage: string;
  /** "bot" or "group": a helper is stopped only from its bot's own chat. */
  chatKind: string;
  /** The bot whose chat this is, "" in a group. */
  chatId: string;
  spaceId: string | undefined;
  memberName: (botId: string) => string;
  memberAvatar: (botId: string) => Row["avatar"];
  /** The chip each bot-to-bot exchange opens with, by its first message; later ones draw none. */
  peerLines: ReadonlyMap<
    string,
    { peerBotId: string; peerBotName: string; count: number; direction: string }
  >;
};

/**
 * A message as rows, one per block this client draws, in the message's order. A block of a kind
 * it does not know draws nothing and leaves the rest of the message in place.
 */
function messageRows(message: LiveThreadMessage, at: number, reading: Reading): Row[] {
  const live = message.id.startsWith("progress:");
  const blocks = message.blocks as MessageBlock[];
  if (blocks.some((block) => block.kind === "delivery")) return [];
  const bubble = message.role === "user" ? "mine" : message.role === "system" ? "note" : "bot";
  const rows: Row[] = [];
  let said = false;
  const selectable =
    bubble !== "note" &&
    !live &&
    !message.id.startsWith("subagent:") &&
    quotableTextBlocks(blocks).length > 0
      ? message.id
      : "";
  const say = (index: number, kind: string, text: string, quoteSource = ""): void => {
    const last = rows.at(-1);
    // Text blocks that follow each other read as one bubble.
    if (last?.kind === kind && kind !== "note") {
      last.text = `${last.text}\n\n${text}`;
      last.quoteSource ||= quoteSource;
      return;
    }
    // The first bubble keeps the message's own id, which is what anchors the transcript.
    const id = said ? `${blockRowId(message.id, index)}:${rows.length}` : message.id;
    said = true;
    rows.push({ ...blankRow(id, kind, at), text, quoteSource });
  };
  const card = (index: number, row: CardRow | null) => {
    if (row) rows.push({ ...blankRow(blockRowId(message.id, index), row.kind, at), ...row });
  };
  let peerShown = false;
  // Keep each block's original index for card actions after hiding the leading quote comments.
  const displayBlocks = blocksWithoutQuoteComments(blocks, message.replyQuotes);
  const skipped = blocks.length - displayBlocks.length;
  displayBlocks.forEach((block, position) => {
    const index = position + skipped;
    const id = blockRowId(message.id, index);
    switch (block.kind) {
      case "text":
        // A bot's tables are drawn as tables; what a person typed stays as they typed it.
        if (bubble !== "bot") {
          if (block.text.trim()) say(index, bubble, block.text.trim(), selectable);
          break;
        }
        splitTables(block.text).forEach((segment, part) => {
          if ("text" in segment) say(index, bubble, flattenLists(segment.text), selectable);
          else
            rows.push({
              ...blankRow(`${blockRowId(message.id, index)}:table${part}`, "table", at),
              table: segment.table.map((line) => ({ cells: line })),
            });
        });
        break;
      case "channel_message":
        if (block.text.trim()) say(index, bubble, block.text.trim());
        break;
      case "progress":
        // A tool's own status line is the steps row's to show.
        if (block.text.trim() && block.activity !== true) say(index, bubble, block.text.trim());
        break;
      case "meta":
        if (block.text.trim()) say(index, "note", block.text.trim());
        break;
      case "ask":
        if (block.outgoingDraft) {
          card(
            index,
            draftRow(block, reading.answerable.has(message.id) && Boolean(message.runId)),
          );
          break;
        }
        if (block.instructionUpdate?.undoVersionId || block.settingsUpdate) {
          card(index, undoRow(block, reading.settled.get(id)));
          break;
        }
        rows.push({
          ...blankRow(id, "ask", at),
          ...askRow(
            block,
            reading.answerable.has(message.id),
            reading.dismissable.has(message.id),
            reading.answerShown.get(message.id)?.has(block) ?? false,
          ),
        });
        break;
      case "tool_question":
        rows.push({
          ...blankRow(id, "form", at),
          ...toolQuestionRow(block, reading.answerable.has(message.id)),
        });
        break;
      case "choice": {
        const choice = reading.settled.get(id) === CLOSE_CHOICE ? null : choiceRow(block);
        if (choice) rows.push({ ...blankRow(id, "ask", at), ...choice });
        break;
      }
      case "image":
        rows.push({
          ...blankRow(id, "image", at),
          text: block.name,
          src: pictureAt(block.artifactId),
          artifactId: block.artifactId,
          skipModel: block.skipModel === true,
          mine: message.role === "user",
        });
        break;
      case "file":
        rows.push({
          ...blankRow(id, "file", at),
          video: artifactPreviewKind(block.mimeType) === "video",
          text: block.name,
          note: formatFileSize(block.size),
          artifactId: block.artifactId,
          mine: message.role === "user",
        });
        break;
      case "app":
        rows.push({
          ...blankRow(id, "app", at),
          text: block.server,
          state: block.prefersBorder === false ? "plain" : "card",
        });
        break;
      case "chart":
        rows.push({ ...blankRow(id, "chart", at), text: block.name });
        break;
      case "products": {
        const products = productCards(id, block.items);
        if (products.items.length) rows.push({ ...blankRow(id, "products", at), products });
        break;
      }
      case "page": {
        const superseded = pageCardSuperseded(reading.newestPages, message.id, block);
        rows.push({
          ...blankRow(id, "page", at),
          text: block.title,
          note: superseded ? "Updated below" : "Page",
          state: superseded ? "superseded" : "",
          artifactId: block.pageId,
          artifactVersion: block.version,
        });
        break;
      }
      case "steps":
        if (
          (reading.showToolActivity || reading.revealedToolMessage === message.id) &&
          block.steps.length > 0
        )
          rows.push({ ...blankRow(id, "steps", at), ...stepsRow(block, live) });
        break;
      case "subagent":
        card(index, helperRow(block, helperStoppable(message, reading.chatKind)));
        break;
      case "cloud_agent":
        card(index, cloudRow(block));
        break;
      case "computer":
        card(
          index,
          computerRow(
            block,
            computerCardBot(message, reading.chatKind, reading.chatId),
            reading.waitingComputerRuns.has(message.runId ?? ""),
            reading.answerableComputerRuns.has(message.runId ?? ""),
            reading.settled.get(id),
          ),
        );
        break;
      case "import_setup": {
        const parsed = MessageBlock.safeParse(block);
        if (
          parsed.success &&
          parsed.data.kind === "import_setup" &&
          !isRetiredImportSetup(parsed.data)
        )
          card(index, setupRow(parsed.data, message.botId ?? reading.chatId, reading.spaceId));
        break;
      }
      case "app_connect":
        card(index, connectRow(block, reading.settled.get(id)));
        break;
      case "mcp_approval":
        card(
          index,
          serverRow(
            block,
            reading.settled.get(id),
            reading.chatKind === "bot" || Boolean(message.botId),
          ),
        );
        break;
      case "bot_message_sent":
      case "bot_message_received": {
        const line = reading.peerLines.get(message.id);
        if (line && !peerShown) card(index, peerRow(line, reading.memberAvatar(line.peerBotId)));
        peerShown = true;
        break;
      }
      case "routine_event": {
        const line = eventLine(block, reading.memberName);
        if (line) {
          say(index, "note", line);
          const row = rows.at(-1);
          if (row && block.webhook && message.botId) row.webhookBotId = message.botId;
        }
        break;
      }
      case "child_bot":
      case "handoff": {
        const line = eventLine(block, reading.memberName);
        if (line) say(index, "note", line);
        break;
      }
      default:
        break;
    }
  });
  return rows;
}

/** The pictures a chat shows that are not on this device yet. */
export function missingPictures(thread: OpenThread): string[] {
  const blocks = (thread.snapshot?.messages ?? []).flatMap(
    (message) => message.blocks as MessageBlock[],
  );
  return blocks.flatMap((block) =>
    block.kind === "image" && !pictureAt(block.artifactId) ? [block.artifactId] : [],
  );
}

function emptyThread(): Thread {
  return {
    threadId: "",
    latestMessageId: "",
    side: false,
    loaded: false,
    refreshRevision: 0,
    rows: [],
    working: false,
    error: "",
    retryRunId: "",
    hasOlder: false,
    viewingHistory: false,
    lastId: "",
    latestMessageSeq: -1,
  };
}

/** The transcript as rows, each new day opened by a day row, as the chat patterns draw it. */
const LABELS = { photo: "Photo", attachment: "Attachment", message: "Message" };

type Members = ReadonlyMap<string, { name: string }>;

const AUTHORS = { you: "You", bot: "Bot" };

/** A message's text as one line of at most 120 characters. */
function oneLine(text: string): string {
  return text.replace(/\s+/gu, " ").slice(0, 120);
}

/** The line over a reply: who it answers and what they said. */
function replyLine(
  message: LiveThreadMessage,
  messages: readonly LiveThreadMessage[],
  members: Members,
  botName: string,
  viewerId: string,
): string {
  if (!message.replyToMessageId && message.replyQuote == null) return "";
  if (isPageOriginReply(message)) return "";
  if (message.replyPreview === null || !message.replyToMessageId)
    return "Original message unavailable";
  const parent = messages.find((entry) => entry.id === message.replyToMessageId);
  const fallback = parent
    ? previewMessageText({ role: parent.role, blocks: parent.blocks as MessageBlock[] }, LABELS)
    : undefined;
  const author = messageAuthorName(
    {
      role: message.replyPreview?.role ?? parent?.role,
      botId: message.replyPreview?.botId ?? parent?.botId,
      author: message.replyPreview?.author ?? parent?.author,
    },
    viewerId,
    (botId) => members.get(botId ?? "")?.name ?? (botName || undefined),
    AUTHORS,
  );
  return `${author}: ${oneLine(replyLineLabel(message, fallback, LABELS))}`;
}

/** What the composer shows while a reply to `messageId` is being written. */
export function replyTargetLabel(
  thread: OpenThread,
  messageId: string,
  botName: string,
  viewerId: string,
): string {
  const snapshot = thread.snapshot;
  const message = snapshot?.messages.find((entry) => entry.id === messageId);
  if (!snapshot || !message) return "";
  const members = new Map((snapshot.members ?? []).map((member) => [member.botId, member]));
  const blocks = message.blocks as MessageBlock[];
  const author = messageAuthorName(
    { ...message, blocks },
    viewerId,
    (botId) => members.get(botId ?? "")?.name ?? (botName || undefined),
    AUTHORS,
  );
  const text = replyLabel(
    undefined,
    previewMessageText({ role: message.role, blocks }, LABELS),
    replyAttachment(blocks),
    LABELS,
  );
  return `${author}: ${oneLine(text)}`;
}

function presentThread(thread: OpenThread) {
  const all = thread.snapshot?.messages ?? [];
  const messages = threadWindowMessages(all, thread.newerCursor);
  const folded = foldPeerReplies(messages, { includePeerReceipts: true });
  const displayed = projectMessageReactions(folded.messages);
  return {
    messages,
    folded,
    // Reactions that arrive live still count under a message in an older window.
    reactions:
      thread.newerCursor === null ? displayed.reactions : projectMessageReactions(all).reactions,
    visibleMessages: displayed.visibleMessages,
    exchanges: peerExchangeLines({ ...folded, messages: displayed.visibleMessages }),
  };
}

export function threadView(
  thread: OpenThread,
  utcOffset: number,
  viewerId: string,
  botName: string,
  showToolActivity: boolean,
  revealedToolMessage: string,
  memberLooks?: ReadonlyMap<string, { color: string; avatarSet: string }>,
  presented = presentThread(thread),
): Thread {
  const snapshot = thread.snapshot;
  if (!snapshot) return emptyThread();
  // In a group each run of one bot's messages opens with who it is.
  const members = new Map((snapshot.members ?? []).map((member) => [member.botId, member]));
  const { messages, visibleMessages, reactions, exchanges } = presented;
  const waitingComputerRuns = activeThreadRuns(snapshot).filter(
    (run) => run.status === "waiting_takeover",
  );
  const reading: Reading = {
    // Until it is known who is signed in, no question is theirs to answer.
    answerable: viewerId ? answerableAskMessageIds(snapshot, viewerId) : new Set(),
    waitingComputerRuns: new Set(waitingComputerRuns.map((run) => run.id)),
    answerableComputerRuns: new Set(
      waitingComputerRuns.filter((run) => viewerId && run.userId === viewerId).map((run) => run.id),
    ),
    dismissable: viewerId ? dismissableAskMessageIds(snapshot, viewerId) : new Set(),
    answerShown: separateAskAnswers(messages as Parameters<typeof separateAskAnswers>[0]),
    newestPages: newestPageCards(
      snapshot.messages.map(({ id, blocks }) => ({ id, blocks: blocks as MessageBlock[] })),
    ),
    settled: thread.settled,
    showToolActivity,
    revealedToolMessage,
    chatKind: thread.kind,
    chatId: thread.kind === "bot" ? thread.id : "",
    spaceId: snapshot.spaceId,
    memberName: (botId) => members.get(botId)?.name ?? "Bot",
    memberAvatar: (botId) => {
      const look = memberLooks?.get(botId) ?? members.get(botId);
      return botAvatar(botId, look?.color ?? "", look?.avatarSet);
    },
    peerLines: exchanges.lines,
  };
  const rows: Row[] = [];
  let day: number | null = null;
  let at = 0;
  let speaker = "";
  for (const message of visibleMessages) {
    const messageAt = message.createdAt ? Date.parse(message.createdAt) : at || Date.now();
    const next = messageRows(message, messageAt, reading);
    const quotes = message.replyQuotes ?? [];
    if (quotes.length && next.length === 0) {
      next.unshift({
        ...blankRow(message.id, message.role === "user" ? "mine" : "bot", messageAt),
      });
    }
    if (next.length === 0) continue;
    const last = next.at(-1);
    // The message's reply line and actions sit on its first bubble, else its first attachment,
    // else the first card it draws (a table alone, say).
    const actionable =
      next.find((row) => row.kind === "mine" || row.kind === "bot") ??
      next.find((row) => row.kind === "image" || row.kind === "file") ??
      next.find((row) => row.kind !== "note");
    const replyRow = actionable ?? next[0];
    if (replyRow) {
      if (quotes.length) {
        replyRow.quotes = quotes.map(({ messageId, quote, comment }) => ({
          messageId,
          text: quote,
          comment: comment ?? "",
        }));
      } else {
        replyRow.reply = replyLine(message, snapshot.messages, members, botName, viewerId);
      }
    }
    if (actionable && !message.id.startsWith("progress:") && !message.id.startsWith("subagent:")) {
      actionable.messageId = message.id;
      actionable.reactable = canReactToThreadMessage(message);
      actionable.pinnable = canPinMessage(message);
      actionable.copy = copyableMessageText({ blocks: message.blocks as MessageBlock[] });
      const images = skippableMessageImages(
        message,
        Boolean(viewerId && message.author?.id === viewerId),
      );
      actionable.imageSkips = [
        ...new Map(images.map(({ artifactId, name }) => [artifactId, name])),
      ].map(([artifactId, name]) => ({ artifactId, name }));
      if (message.role === "bot") {
        const words = speechFromBlocks(message.blocks as MessageBlock[]);
        actionable.spoken = speakable(words) ? words : "";
        actionable.voiceBotId = message.botId ?? snapshot.botId ?? "";
      }
    }
    // A multi-block message gets one receipt, below its final row.
    if (last && thread.kind === "bot") last.sideAnchor = message.id;
    const counts = reactions.get(message.id);
    if (last && counts)
      last.reactions = [...counts].map(([emoji, count]) =>
        count > 1 ? `${emoji} ${count}` : emoji,
      );
    at = messageAt;
    const messageDay = Math.floor((at + utcOffset * 60_000) / DAY_MS);
    if (messageDay !== day) {
      rows.push(blankRow(`day:${messageDay}`, "day", at));
      speaker = "";
    }
    day = messageDay;
    const member = message.role === "bot" && message.botId ? members.get(message.botId) : undefined;
    if (member && member.botId !== speaker) {
      rows.push({
        ...blankRow(`author:${message.id}`, "author", at),
        text: member.name,
        avatar: reading.memberAvatar(member.botId),
      });
    }
    speaker = member?.botId ?? "";
    rows.push(...next);
  }
  const runs = activeThreadRuns(snapshot);
  const working = runs.some((run) => isActive(run.status as Parameters<typeof isActive>[0]));
  // A run that is working but has nothing live to show yet still shows the bot at work.
  const last = rows.at(-1);
  // A run waiting on the person is not at work: its question is what shows.
  if (thread.newerCursor === null && runs.some((run) => isRunWorking(run.status))) {
    const activity = liveActivityLine(snapshot.messages);
    // In a group the last step may belong to a different run.
    if (
      last?.kind === "steps" &&
      last.state === "live" &&
      !(activity?.modelRetry && runs.length > 1)
    ) {
      if (activity?.modelRetry) last.note = activity.text;
    } else {
      rows.push({
        ...blankRow("working", "working", at || Date.now()),
        text: showToolActivity || activity?.modelRetry ? (activity?.text.trim() ?? "") : "",
      });
    }
  }
  const failed = !working && snapshot.run?.status === "failed" ? snapshot.run : null;
  const latest = snapshot.messages.findLast(
    (message) => !message.id.startsWith("progress:") && !message.id.startsWith("subagent:"),
  );
  return {
    threadId: snapshot.threadId,
    latestMessageId: latest?.id ?? "",
    side: thread.kind.startsWith("side:"),
    loaded: true,
    refreshRevision: thread.seq,
    rows,
    working,
    error: failed ? normalizeRunError(failed.error ?? "", undefined, "en-US", at).summary : "",
    retryRunId: failed && canRetryRun(failed, viewerId) ? failed.id : "",
    hasOlder: snapshot.olderCursor != null,
    viewingHistory: thread.newerCursor !== null,
    lastId: rows.at(-1)?.id ?? "",
    latestMessageSeq: latest?.seq ?? -1,
  };
}

/**
 * The row a jump to `messageId` lands on: the bubble that carries its actions, else its own row (a
 * note), else its first block's.
 */
export function locateMessageRow(
  thread: OpenThread,
  messageId: string,
  viewerId: string,
): { rowId: string; revealedToolMessage: string } {
  const presented = presentThread(thread);
  const rows = threadView(thread, 0, viewerId, "", false, messageId, undefined, presented).rows;
  const rowFor = (id: string) =>
    rows.find((entry) => entry.messageId === id) ??
    rows.find((entry) => entry.id === id || entry.id.startsWith(`${id}#`));
  const direct = rowFor(messageId);
  const revealedToolMessage = rows.some(
    (row) => row.kind === "steps" && (row.id === messageId || row.id.startsWith(`${messageId}#`)),
  )
    ? messageId
    : "";
  if (direct || !thread.snapshot) return { rowId: direct?.id ?? "", revealedToolMessage };

  const { folded, exchanges } = presented;
  const marker = jumpTargetId(folded, folded.markerOf.get(messageId) ?? messageId);
  return { rowId: rowFor(exchanges.lineOf.get(marker) ?? marker)?.id ?? "", revealedToolMessage };
}
