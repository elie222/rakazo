import type { MessageBlock } from "@rakazo/contracts";
import type { LiveThreadMessage } from "@rakazo/core/live-thread";
import {
  appConnectedInput,
  appConnectRequest,
  isPendingTakeoverComputer,
  MCP_PRESET_CONNECTOR_ID,
  mcpPresetForBlock,
  OutgoingDraftValues,
  outgoingDraftAnswer,
  takeoverComputerSettledState,
} from "@rakazo/core/thread-cards";
import type { Store } from "../../app.contract.d.ts";
import { ApiError, KEPT, Refusal, rethrowBake, rpc } from "../api/client.ts";
import { mcpSignInRequest, mcpSignInUrl } from "../apps/mcp-sign-in.ts";
import {
  APPROVE,
  CLOSE_CHOICE,
  CONNECT,
  computerCardBot,
  DISCARD,
  NOT_NOW,
  SEND,
  STOP,
  UNDO,
} from "./card-rows.ts";
import type { OpenThread } from "./thread-store.ts";
import { threadTarget } from "./thread-store.ts";

type Card = {
  store: Store;
  kind: string;
  id: string;
  thread: OpenThread;
  message: LiveThreadMessage;
  block: MessageBlock;
  rowId: string;
  threadId: string;
};

/** The draft as the card's fields hold it: to (not a post's), then subject (an email's), then the message. */
function editedDraft(block: Extract<MessageBlock, { kind: "ask" }>, values: readonly string[]) {
  const kind = block.outgoingDraft?.values.kind;
  const [to = "", ...rest] = values.map((value) => value.trim());
  const parsed = OutgoingDraftValues.safeParse(
    kind === "email"
      ? { kind, to, subject: rest[0] ?? "", body: values[2] ?? "" }
      : kind === "post"
        ? { kind, body: values[0] ?? "" }
        : { kind: "message", to, body: values[1] ?? "" },
  );
  if (!parsed.success)
    throw new Refusal(
      kind === "email"
        ? "Add a valid address and a subject or message."
        : kind === "post"
          ? "Add a message."
          : "Add a recipient and a message.",
    );
  return parsed.data;
}

/** Both conversation types submit the same edited draft to the server. */
export function draftAnswer(
  block: Extract<MessageBlock, { kind: "ask" }>,
  optionId: string,
  values: readonly string[],
): string {
  return optionId === DISCARD ? DISCARD : outgoingDraftAnswer(editedDraft(block, values));
}

/**
 * A press on one of the richer cards: a draft sent or discarded, a helper stopped, a change undone,
 * a server approved or put off, an onboarding question closed. False when the block is not one.
 */
export async function answerCard(card: Card, optionId: string, values: readonly string[]) {
  const { store, kind, id, thread, message, block, rowId } = card;
  const target = threadTarget(kind, id);
  if (block.kind === "computer" && (optionId === "done" || optionId === "skipped")) {
    const botId = computerCardBot(message, kind, id);
    if (!botId || !message.runId || !isPendingTakeoverComputer(block) || thread.settled.has(rowId))
      throw new Refusal("The bot is no longer waiting.");
    await rpc(
      store,
      "computer/release",
      { botId, runId: message.runId, reason: optionId },
      { space: thread.snapshot?.spaceId },
    );
    thread.settled.set(rowId, takeoverComputerSettledState(optionId));
    return true;
  }
  if (block.kind === "ask" && block.outgoingDraft && (optionId === SEND || optionId === DISCARD)) {
    await rpc(store, "threads/answer", {
      ...target,
      runId: message.runId ?? "",
      messageId: message.id,
      answer: draftAnswer(block, optionId, values),
    });
    return true;
  }
  if (block.kind === "ask" && optionId === UNDO) {
    const { instructionUpdate, settingsUpdate } = block;
    if (instructionUpdate?.undoVersionId)
      await rpc(store, "bots/restoreInstructions", {
        botId: instructionUpdate.botId,
        versionId: instructionUpdate.undoVersionId,
        expectedInstructions: instructionUpdate.after,
        undo: true,
      });
    else if (settingsUpdate)
      await rpc(store, "bots/update", {
        botId: settingsUpdate.botId,
        ...settingsUpdate.before,
        expectedSettings: settingsUpdate.after,
      });
    else return false;
    thread.settled.set(rowId, UNDO);
    return true;
  }
  if (block.kind === "subagent" && optionId === STOP && kind === "bot") {
    await rpc(store, "threads/stopHelper", { botId: id, messageId: message.id });
    return true;
  }
  if (block.kind === "mcp_approval" && (optionId === APPROVE || optionId === NOT_NOW)) {
    const botId = message.botId ?? (kind === "bot" ? id : "");
    if (!botId) throw new Refusal("This server cannot be assigned without a bot.");
    const decision = {
      botId,
      serverId: block.serverId,
      threadId: card.threadId,
      messageId: message.id,
    };
    const options = { space: thread.snapshot?.spaceId };
    if (optionId === APPROVE) await rpc(store, "mcp/assignments/approve", decision, options);
    else await rpc(store, "mcp/assignments/dismiss", decision, options);
    thread.settled.set(rowId, optionId === APPROVE ? "connected" : "dismissed");
    return true;
  }
  if (block.kind === "choice" && optionId === CLOSE_CHOICE) {
    await rpc(store, "onboarding/dismissFocus", { botId: id });
    thread.settled.set(rowId, CLOSE_CHOICE);
    return true;
  }
  return false;
}

/**
 * Starts the sign-in an app or server card asks for. "" for `url` when none is needed: an app
 * connected at once, or a server approved.
 */
export async function beginCardSignIn(
  card: Card,
  native: boolean,
): Promise<{ url: string; connectionId: string }> {
  const { store, message, block } = card;
  if (block.kind === "app_connect") {
    if (block.connectorId === MCP_PRESET_CONNECTOR_ID) {
      const preset = mcpPresetForBlock(block);
      if (!preset?.signIn || !preset.url || preset.deviceFlow)
        throw new Refusal("Open this card on web or mobile to finish setup.");
      const botId = message.botId ?? (card.kind === "bot" ? card.id : "");
      if (!botId) throw new Refusal("This server cannot be assigned without a bot.");
      const space = card.thread.snapshot?.spaceId ?? store.get(KEPT.space) ?? "";
      const request = mcpSignInRequest(store, space);
      const id = block.accountServerId ?? block.accountParentId;
      const { server, signIn, setupRequired } = await rpc(
        store,
        "mcp/servers/connect",
        {
          name: preset.name,
          endpoint: preset.url,
          card: {
            botId,
            threadId: card.threadId,
            messageId: message.id,
            appProvider: block.provider,
          },
          ...(id ? { account: { id } } : {}),
          offerSetup: true,
          ...(native ? { client: "exact" } : {}),
        },
        request,
      );
      if (setupRequired || signIn.status === "authorization_not_requested")
        throw new Refusal("Open this card on web or mobile to finish setup.");
      const url = await mcpSignInUrl(store, request, server.id, signIn, native, {
        kind: card.kind,
        id: card.id,
      });
      if (!url) card.thread.stale = true;
      return { url, connectionId: native ? "" : server.id };
    }
    const request = appConnectRequest(block);
    const started =
      request.procedure === "connections/reconnectOrganization"
        ? await rpc(store, "connections/reconnectOrganization", request.input)
        : await rpc(store, "connections/begin", request.input);
    const url = started.authorizationUrl ?? "";
    if (!url) await finishCardSignIn(card, started.connectionId);
    return { url, connectionId: started.connectionId };
  }
  if (block.kind === "mcp_approval") {
    const botId = message.botId ?? (card.kind === "bot" ? card.id : "");
    if (!botId) throw new Refusal("This server cannot be assigned without a bot.");
    const approval = { botId, threadId: card.threadId, messageId: message.id };
    const space = card.thread.snapshot?.spaceId ?? store.get(KEPT.space) ?? "";
    const request = mcpSignInRequest(store, space);
    const begun = await rpc(
      store,
      "mcp/oauth/begin",
      {
        serverId: block.serverId,
        card: approval,
        ...(native ? { client: "exact" } : {}),
      },
      request,
    );
    if (begun.status === "authorization_required") {
      const url = await mcpSignInUrl(store, request, block.serverId, begun, native, {
        kind: card.kind,
        id: card.id,
      });
      return { url, connectionId: native ? "" : block.serverId };
    }
    await answerCard(card, APPROVE, []);
    return { url: "", connectionId: block.serverId };
  }
  throw new Refusal("This card has nothing to connect.");
}

/**
 * Whether the sign-in a card opened has finished: "connected", "pending", or "stopped" when there
 * is nothing left to wait for. A finished one settles its card.
 */
export async function checkCardSignIn(card: Card, connectionId: string): Promise<string> {
  const { store, block } = card;
  if (block.kind === "app_connect" && block.connectorId === MCP_PRESET_CONNECTOR_ID) {
    if (block.status === "connected") return "connected";
    const servers = await rpc(store, "mcp/servers/list", undefined);
    const server = servers.find((entry) => entry.id === connectionId);
    return !server ? "stopped" : server.oauthStatus === "connected" ? "connected" : "pending";
  }
  if (block.kind === "mcp_approval") {
    const servers = await rpc(store, "mcp/servers/list", undefined);
    const server = servers.find((entry) => entry.id === block.serverId);
    if (!server) return "stopped";
    if (server.oauthStatus !== "connected") return "pending";
    await answerCard(card, APPROVE, []);
    return "connected";
  }
  try {
    const row = await rpc(store, "connections/complete", { connectionId });
    if (row.status === "error") throw new Refusal("The connection failed.");
    if (row.status !== "connected") return row.status;
  } catch (error) {
    rethrowBake(error);
    if (error instanceof ApiError && error.code === "NOT_FOUND") return "stopped";
    throw error;
  }
  await finishCardSignIn(card, connectionId);
  return "connected";
}

/** An app connected from its card: the bot carries on with the work that waited for it. */
async function finishCardSignIn(card: Card, _connectionId: string): Promise<void> {
  const { store, kind, id, thread, message, block, rowId, threadId } = card;
  if (block.kind !== "app_connect") return;
  thread.settled.set(rowId, CONNECT);
  const botId = message.botId ?? (kind === "bot" ? id : "");
  if (!botId) return;
  // The card shows connected either way; a nudge that fails is reported beside it.
  await rpc(
    store,
    "onboarding/appConnected",
    appConnectedInput(botId, threadId, block, message.id),
  );
}
