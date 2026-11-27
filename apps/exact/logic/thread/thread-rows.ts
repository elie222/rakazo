import type { MessageBlock } from "@rakazo/contracts";
import type { LiveThreadMessage } from "@rakazo/core/live-thread";
import { activeThreadRuns, isActive } from "@rakazo/core/live-thread";
import {
  answerableAskMessageIds,
  canRetryRun,
  isRunWorking,
  normalizeRunError,
  separateAskAnswers,
} from "@rakazo/core/thread-cards";
import type { Result } from "../../app.contract.d.ts";
import { botAvatar, NO_AVATAR } from "../inbox/inbox.ts";
import { askRow, choiceRow } from "./ask-rows.ts";
import { pictureAt, sizeLabel } from "./attachments.ts";
import { flattenLists } from "./markdown-lists.ts";
import { splitTables } from "./markdown-tables.ts";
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
    author: "",
    at,
    detail: "",
    code: false,
    note: "",
    state: "",
    options: [],
    steps: [],
    mine: false,
    src: "",
    avatar: NO_AVATAR,
    table: [],
  };
}

/** A block's row id, which also says where its block is: `<message id>#<block index>`. */
function blockRowId(messageId: string, index: number): string {
  return `${messageId}#${index}`;
}

/** The message and block a row id names. */
export function rowBlock(rowId: string): { messageId: string; index: number } {
  const split = rowId.lastIndexOf("#");
  return { messageId: rowId.slice(0, split), index: Number(rowId.slice(split + 1)) };
}

type Reading = {
  answerable: ReadonlySet<string>;
  /** Asks whose typed answer is already in the transcript as the person's own message. */
  answerShown: ReadonlyMap<string, ReadonlySet<MessageBlock>>;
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
  const say = (index: number, kind: string, text: string): void => {
    const last = rows.at(-1);
    // Text blocks that follow each other read as one bubble.
    if (last?.kind === kind && kind !== "note") {
      last.text = `${last.text}\n\n${text}`;
      return;
    }
    // The first bubble keeps the message's own id, which is what anchors the transcript.
    const id = said ? `${blockRowId(message.id, index)}:${rows.length}` : message.id;
    said = true;
    rows.push({ ...blankRow(id, kind, at), text });
  };
  blocks.forEach((block, index) => {
    const id = blockRowId(message.id, index);
    switch (block.kind) {
      case "text":
        // A bot's tables are drawn as tables; what a person typed stays as they typed it.
        if (bubble !== "bot") {
          if (block.text.trim()) say(index, bubble, block.text.trim());
          break;
        }
        splitTables(block.text).forEach((segment, part) => {
          if ("text" in segment) say(index, bubble, flattenLists(segment.text));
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
        rows.push({
          ...blankRow(id, "ask", at),
          ...askRow(
            block,
            reading.answerable.has(message.id),
            reading.answerShown.get(message.id)?.has(block) ?? false,
          ),
        });
        break;
      case "choice": {
        const choice = choiceRow(block);
        if (choice) rows.push({ ...blankRow(id, "ask", at), ...choice });
        break;
      }
      case "image":
        rows.push({
          ...blankRow(id, "image", at),
          text: block.name,
          src: pictureAt(block.artifactId).src,
          mine: message.role === "user",
        });
        break;
      case "file":
        rows.push({
          ...blankRow(id, "file", at),
          text: block.name,
          note: sizeLabel(block.size),
          mine: message.role === "user",
        });
        break;
      case "steps":
        if (block.steps.length > 0)
          rows.push({ ...blankRow(id, "steps", at), ...stepsRow(block, live) });
        break;
      default:
        break;
    }
  });
  return rows;
}

/** What a tool last said it is doing, for a run that has nothing else to show yet. */
function liveActivity(thread: OpenThread): string {
  const live = thread.snapshot?.messages.findLast((message) => message.id.startsWith("progress:"));
  const status = (live?.blocks as MessageBlock[] | undefined)?.findLast(
    (block) => block.kind === "progress" && block.activity === true,
  );
  return status?.kind === "progress" ? status.text.trim() : "";
}

/** The pictures a chat shows that are not on this device yet. */
export function missingPictures(thread: OpenThread): string[] {
  const blocks = (thread.snapshot?.messages ?? []).flatMap(
    (message) => message.blocks as MessageBlock[],
  );
  return blocks.flatMap((block) =>
    block.kind === "image" && !pictureAt(block.artifactId).known ? [block.artifactId] : [],
  );
}

export function emptyThread(): Thread {
  return {
    loaded: false,
    rows: [],
    working: false,
    error: "",
    retryRunId: "",
    hasOlder: false,
    lastId: "",
    firstId: "",
  };
}

/** The transcript as rows, each new day opened by a day row, as the chat patterns draw it. */
export function threadView(thread: OpenThread, utcOffset: number, viewerId: string): Thread {
  const snapshot = thread.snapshot;
  if (!snapshot) return emptyThread();
  const reading: Reading = {
    answerable: answerableAskMessageIds(snapshot, viewerId || undefined),
    answerShown: separateAskAnswers(snapshot.messages as Parameters<typeof separateAskAnswers>[0]),
  };
  // In a group each run of one bot's messages opens with who it is.
  const members = new Map((snapshot.members ?? []).map((member) => [member.botId, member]));
  const rows: Row[] = [];
  let day: number | null = null;
  let at = 0;
  let speaker = "";
  for (const message of snapshot.messages) {
    const messageAt = message.createdAt ? Date.parse(message.createdAt) : at || Date.now();
    const next = messageRows(message, messageAt, reading);
    if (next.length === 0) continue;
    at = messageAt;
    const messageDay = Math.floor((at + utcOffset * 60_000) / DAY_MS);
    if (messageDay !== day) {
      rows.push(blankRow(`day:${messageDay}`, "day", at));
      speaker = "";
    }
    day = messageDay;
    const member = message.role === "bot" && message.botId ? members.get(message.botId) : undefined;
    if (member && member.botId !== speaker)
      rows.push({
        ...blankRow(`author:${message.id}`, "author", at),
        text: member.name,
        avatar: botAvatar(member.botId, member.color),
      });
    speaker = member?.botId ?? "";
    rows.push(...next);
  }
  const runs = activeThreadRuns(snapshot);
  const working = runs.some((run) => isActive(run.status as Parameters<typeof isActive>[0]));
  // A run that is working but has nothing live to show yet still shows the bot at work.
  const last = rows.at(-1);
  const showsWork = last?.kind === "steps" && last.state === "live";
  // A run waiting on the person is not at work: its question is what shows.
  if (runs.some((run) => isRunWorking(run.status)) && !showsWork)
    rows.push({ ...blankRow("working", "working", at || Date.now()), text: liveActivity(thread) });
  const failed = !working && snapshot.run?.status === "failed" ? snapshot.run : null;
  const messages = rows.filter((entry) => entry.kind !== "day");
  return {
    loaded: true,
    rows,
    working,
    error: failed ? normalizeRunError(failed.error ?? "", undefined, "en-US", at).summary : "",
    retryRunId: failed && canRetryRun(failed, viewerId) ? failed.id : "",
    hasOlder: snapshot.olderCursor != null,
    lastId: rows.at(-1)?.id ?? "",
    firstId: messages[0]?.id ?? "",
  };
}
