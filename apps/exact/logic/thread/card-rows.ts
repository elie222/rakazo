import type { MessageBlock } from "@rakazo/contracts";
import { isImportSetupVerifiable } from "@rakazo/core/import-setup";
import type { LiveThreadMessage } from "@rakazo/core/live-thread";
import {
  cloudAgentHttpsUrl,
  helperCardState,
  isPendingTakeoverComputer,
  outgoingDraftPresentation,
} from "@rakazo/core/thread-cards";
import type { Result } from "../../app.contract.d.ts";
import { botAvatar } from "../bots/avatar.ts";
import { need } from "../bots/import-status.ts";

type Row = Result<"thread">["rows"][number];
type Option = Row["options"][number];
type Field = Row["fields"][number];
type AskBlock = Extract<MessageBlock, { kind: "ask" }>;
type PeerLabel = { peerBotId: string; peerBotName: string; count: number; direction: string };

/** The parts of a card row its block decides; the caller adds its id and time. */
export type CardRow = Partial<Row> & Pick<Row, "kind">;

/** The press a card's settled outcome is remembered under, beside its row. */
export const UNDO = "undo";
export const STOP = "stop";
export const CONNECT = "connect";
export const APPROVE = "approve";
export const NOT_NOW = "not-now";
export const SEND = "send";
export const DISCARD = "deny";
export { DISMISSED_CHOICE as CLOSE_CHOICE } from "./ask-rows.ts";

const option = (id: string, label: string): Option => ({ id, letter: "", label, chosen: false });

export function computerCardBot(message: LiveThreadMessage, kind: string, id: string): string {
  return message.botId ?? (kind === "bot" ? id : "");
}

export function computerRow(
  block: Extract<MessageBlock, { kind: "computer" }>,
  botId: string,
  waiting: boolean,
  canAnswer: boolean,
  settled: string | undefined,
): CardRow {
  const asked = isPendingTakeoverComputer(block);
  const pending = asked && waiting && !settled;
  return {
    kind: "computer",
    text: block.text,
    state: pending ? "pending" : "settled",
    note: settled ?? (asked && !waiting ? "Closed" : block.state),
    computerBotId: botId,
    options:
      pending && botId && canAnswer ? [option("skipped", "Skip"), option("done", "I’m done")] : [],
  };
}

const valueField = (key: string, label: string, kind: string, value: string): Field => ({
  key,
  label,
  kind,
  value,
  required: false,
  choices: [],
  description: "",
});

/** An email, message or public post the bot drafted, which the person edits, sends or discards. */
export function draftRow(block: AskBlock, canAnswer: boolean): CardRow | null {
  const draft = block.outgoingDraft;
  if (!draft) return null;
  const { status, shown, isPost, isReply } = outgoingDraftPresentation(
    block,
    draft.values,
    draft.values,
    canAnswer,
  );
  const open = status === "pending";
  return {
    kind: "draft",
    text: isReply ? `${draft.source} reply` : `${draft.source} draft`,
    detail: open ? (block.detail ?? "") : "",
    state: open ? "open" : status,
    link: isPost ? (draft.replyLink ?? "") : "",
    options: open
      ? [option(SEND, block.actions?.find(({ id }) => id === "allow")?.label ?? "Send")]
      : [],
    note: open
      ? ""
      : status === "expired"
        ? "Expired"
        : status === "discarded"
          ? "Discarded"
          : status === "approved"
            ? "Approved"
            : "No longer active",
    fields: [
      ...(isPost
        ? []
        : [
            valueField(
              "to",
              "To",
              shown.kind === "email" ? "email" : "text",
              // `isPost` is a boolean from another module, so the compiler cannot narrow `shown`.
              "to" in shown ? shown.to : "",
            ),
          ]),
      ...(shown.kind === "email" ? [valueField("subject", "Subject", "text", shown.subject)] : []),
      valueField("body", "Message", "body", shown.body),
    ],
  };
}

/** A change the bot made from chat that the person can take back. */
export function undoRow(block: AskBlock, settled: string | undefined): CardRow | null {
  if (!block.instructionUpdate?.undoVersionId && !block.settingsUpdate) return null;
  return {
    kind: "undo",
    text: block.instructionUpdate ? "Instructions updated" : "Settings updated",
    state: settled === UNDO ? "restored" : "open",
    options: [option(UNDO, settled === UNDO ? "Restored" : "Undo")],
  };
}

/** A helper the bot started: folded to its name, status and task; open, its report. */
export function helperRow(
  block: Extract<MessageBlock, { kind: "subagent" }>,
  stoppable: boolean,
): CardRow {
  const { stopped, failed, body } = helperCardState(block);
  const running = block.status === "running";
  return {
    kind: "helper",
    text: block.name,
    detail: block.task,
    body,
    state: running ? "running" : stopped ? "stopped" : failed ? "failed" : "done",
    note: running ? "Running" : stopped ? "Stopped" : failed ? "Failed" : "Completed",
    options: running && stoppable ? [option(STOP, "Stop")] : [],
  };
}

const CLOUD_STATUS: Record<string, string> = {
  running: "running",
  finished: "finished",
  cancelled: "cancelled",
  expired: "expired",
  failed: "failed",
};

/** A cloud coding agent's card, which opens its pull request or its own page. */
export function cloudRow(block: Extract<MessageBlock, { kind: "cloud_agent" }>): CardRow {
  const pullRequest = cloudAgentHttpsUrl(block.prUrl);
  return {
    kind: "cloud",
    text: block.title || "Cloud agent",
    note: CLOUD_STATUS[block.status] ?? "failed",
    state: block.status === "running" ? "running" : block.status === "finished" ? "done" : "failed",
    detail: pullRequest ? "Pull request" : (block.branch ?? ""),
    link: pullRequest ?? cloudAgentHttpsUrl(block.url) ?? "",
  };
}

/** An app the bot asks to be connected. */
export function connectRow(
  block: Extract<MessageBlock, { kind: "app_connect" }>,
  settled: string | undefined,
): CardRow {
  const connected = block.status === "connected" || settled === CONNECT;
  return {
    kind: "connect",
    text: block.name,
    detail: block.organizationConnectionId ? "Organization" : block.description,
    src: block.logo ?? "",
    state: connected ? "connected" : "open",
    options: connected
      ? []
      : [option(CONNECT, block.organizationConnectionId ? "Reconnect" : "Connect")],
  };
}

/** An MCP server the bot added, which the person approves (signing in first if it asks). */
export function serverRow(
  block: Extract<MessageBlock, { kind: "mcp_approval" }>,
  settled: string | undefined,
  canAnswer: boolean,
): CardRow {
  const status = block.status === "pending" && settled ? settled : block.status;
  return {
    kind: "server",
    text: `Connect MCP server “${block.name}”`,
    detail: block.endpoint ?? `stdio (${block.transport})`,
    state: status === "connected" ? "connected" : status === "dismissed" ? "closed" : "open",
    note:
      status === "connected"
        ? "Connected"
        : status === "dismissed"
          ? "Dismissed. Reconnect anytime from MCP settings."
          : "",
    options:
      status === "pending" && canAnswer
        ? [option(APPROVE, block.needsOAuth ? "Authorize" : "Approve"), option(NOT_NOW, "Not now")]
        : [],
  };
}

/** What an imported agent needs to set up, with the destination for each actionable item. */
export function setupRow(
  block: Extract<MessageBlock, { kind: "import_setup" }>,
  botId: string,
  spaceId: string | undefined,
): CardRow {
  return {
    kind: "setup",
    text: "Finish setting up",
    fields: block.items.map((item, index) => {
      const detail =
        item.kind === "model"
          ? need({ kind: "api_key", provider: item.providerName ?? item.provider })
          : item.kind === "routine"
            ? need({ kind: "turn_on" })
            : item.needs.map(need).join(", ");
      return {
        ...valueField(
          item.kind === "model"
            ? "/settings/models"
            : item.kind === "mcp"
              ? `/apps/mcp/${encodeURIComponent(item.serverId)}${spaceId ? `?space=${encodeURIComponent(spaceId)}` : ""}`
              : item.kind === "routine" && botId
                ? `/bot/${botId}/routine/${item.routineId}`
                : `:${index}`,
          item.kind === "model" ? item.title : item.name,
          item.kind,
          "",
        ),
        description: [detail, isImportSetupVerifiable(item) ? "" : "Check this yourself"]
          .filter(Boolean)
          .join(", "),
      };
    }),
  };
}

/** The chip a bot-to-bot exchange leaves in the chat, which opens the exchange. */
export function peerRow(line: PeerLabel): CardRow {
  const peer = line.peerBotName;
  return {
    kind: "peer",
    text:
      line.count > 1
        ? `${line.count} messages with ${peer}`
        : line.direction === "sent"
          ? `Messaged ${peer}`
          : `Message from ${peer}`,
    link: line.peerBotId,
    body: peer,
    avatar: botAvatar(line.peerBotId, ""),
  };
}

const ROUTINE_CHANGE: Record<string, (name: string) => string> = {
  created: (name) => `Created routine "${name}"`,
  updated: (name) => `Updated routine "${name}"`,
  enabled: (name) => `Enabled routine "${name}"`,
  disabled: (name) => `Disabled routine "${name}"`,
  deleted: (name) => `Deleted routine "${name}"`,
  ended: (name) => `Routine "${name}" ended`,
};

/** The one line a block that only reports something reads as, "" for one that reads as nothing. */
export function eventLine(block: MessageBlock, memberName: (botId: string) => string): string {
  switch (block.kind) {
    case "routine_event":
      return ROUTINE_CHANGE[block.change]?.(block.name) ?? "";
    case "child_bot":
      return block.status === "archived"
        ? `${block.name} archived`
        : block.status === "deleted"
          ? `${block.name} deleted`
          : block.name;
    case "handoff":
      return `${memberName(block.toBotId)} ← ${memberName(block.fromBotId)}: ${block.text}`;
    default:
      return "";
  }
}

/** Whether a helper card can be stopped from here: a background helper's saved card. */
export function helperStoppable(message: LiveThreadMessage, kind: string): boolean {
  return (
    kind === "bot" && !message.id.startsWith("subagent:") && !message.id.startsWith("progress:")
  );
}
