import type { MessageBlock } from "@rakazo/contracts";
import { loadPeerHistory, peerConversations } from "@rakazo/core/thread-cards";
import type { Result, Store } from "../../app.contract.d.ts";
import { reply, rpc } from "../api/client.ts";

type PeerChat = Result<"peerChat">;

/** What a peer message shows here: its words, else what it carries. */
function lineText(text: string, blocks: readonly MessageBlock[] | undefined): string {
  if (text.trim()) return text.trim();
  return (blocks ?? [])
    .flatMap((block) =>
      block.kind === "file" || block.kind === "image"
        ? [block.name]
        : block.kind === "page"
          ? [block.title]
          : block.kind === "chart"
            ? [block.name]
            : [],
    )
    .join("\n");
}

/**
 * A bot's exchange with another bot, read only, oldest first. It reads the bot's whole history,
 * peer runs included, as the other clients do.
 */
export async function peerChat(
  store: Store,
  kind: string,
  id: string,
  peerBotId: string,
): Promise<PeerChat> {
  let chat: PeerChat = { error: "", name: "", lines: [] };
  if (kind !== "bot" || !peerBotId) return chat;
  const answer = await reply(async () => {
    const messages = await loadPeerHistory({
      signal: new AbortController().signal,
      loadPage: (before) =>
        rpc(store, "threads/messages", {
          botId: id,
          includePeerRuns: true,
          ...(before === undefined ? {} : { before }),
        }),
    });
    const conversation = peerConversations(
      messages.map((message) => ({ ...message, createdAt: message.createdAt ?? "" })),
    ).find((entry) => entry.peerBotId === peerBotId);
    chat = {
      error: "",
      name: conversation?.peerBotName ?? "",
      lines: (conversation?.messages ?? []).map((message, index) => ({
        id: `${message.messageId}:${index}`,
        mine: message.direction === "sent",
        text: lineText(message.text, message.blocks),
      })),
    };
  });
  return { ...chat, error: answer.error };
}
