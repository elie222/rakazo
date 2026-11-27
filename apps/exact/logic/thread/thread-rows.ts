import type { MessageBlock } from "@rakazo/contracts";
import type { LiveThreadMessage } from "@rakazo/core/live-thread";
import { activeThreadRuns, isActive } from "@rakazo/core/live-thread";
import type { Result } from "../../app.contract.d.ts";
import type { OpenThread } from "./thread-store.ts";

type Thread = Result<"thread">;
type Row = Thread["rows"][number];

const DAY_MS = 86_400_000;

/** The words a block shows in a plain transcript, or "" for one this client does not draw yet. */
function blockText(block: MessageBlock): string {
  switch (block.kind) {
    case "text":
    case "meta":
    case "ask":
    case "channel_message":
      return block.text;
    case "progress":
      return block.text;
    case "image":
    case "file":
      return block.name;
    default:
      return "";
  }
}

function row(message: LiveThreadMessage, fallbackAt: number): Row | null {
  const live = message.id.startsWith("progress:");
  const blocks = message.blocks as MessageBlock[];
  const text = blocks.map(blockText).filter(Boolean).join("\n\n").trim();
  const activity =
    live && blocks.every((block) => block.kind !== "progress" || block.activity === true);
  if (!text && !live) return null;
  return {
    id: message.id,
    kind:
      message.role === "user"
        ? "mine"
        : message.role === "system"
          ? "note"
          : live && (activity || !text)
            ? "working"
            : "bot",
    text: live && !text ? "" : text,
    author: message.author?.name ?? "",
    at: message.createdAt ? Date.parse(message.createdAt) : fallbackAt,
  };
}

export function emptyThread(): Thread {
  return {
    loaded: false,
    rows: [],
    working: false,
    error: "",
    hasOlder: false,
    lastId: "",
    firstId: "",
  };
}

/** The transcript as rows, each new day opened by a day row, as the chat patterns draw it. */
export function threadView(thread: OpenThread, utcOffset: number): Thread {
  const snapshot = thread.snapshot;
  if (!snapshot) return emptyThread();
  const rows: Row[] = [];
  let day: number | null = null;
  let at = 0;
  for (const message of snapshot.messages) {
    const next = row(message, at || Date.now());
    if (!next) continue;
    at = next.at;
    const messageDay = Math.floor((next.at + utcOffset * 60_000) / DAY_MS);
    if (messageDay !== day)
      rows.push({ id: `day:${messageDay}`, kind: "day", text: "", author: "", at: next.at });
    day = messageDay;
    rows.push(next);
  }
  const runs = activeThreadRuns(snapshot);
  const working = runs.some((run) => isActive(run.status as Parameters<typeof isActive>[0]));
  const failed = snapshot.run?.status === "failed" ? (snapshot.run.error ?? "") : "";
  // A run that has started but not yet said anything still shows the bot at work.
  if (working && rows.at(-1)?.kind !== "working") {
    rows.push({ id: "working", kind: "working", text: "", author: "", at: at || Date.now() });
  }
  const messages = rows.filter((entry) => entry.kind !== "day");
  return {
    loaded: true,
    rows,
    working,
    error: working ? "" : failed,
    hasOlder: snapshot.olderCursor != null,
    lastId: rows.at(-1)?.id ?? "",
    firstId: messages[0]?.id ?? "",
  };
}
