import type { MessageBlock } from "@rakazo/contracts";
import { loadPeerHistory, peerConversations } from "@rakazo/core/thread-cards";
import type { Result, Store } from "../../app.contract.d.ts";
import { reply, rpc } from "../api/client.ts";

type PeerChat = Result<"peerChat">;

type PeerAttachment = PeerChat["lines"][number]["attachments"][number];

function attachments(blocks: readonly MessageBlock[]): PeerAttachment[] {
  return blocks.flatMap((block): PeerAttachment[] => {
    if (block.kind === "image" || block.kind === "file")
      return [{ id: block.artifactId, kind: block.kind, name: block.name }];
    if (block.kind === "page") return [{ id: block.pageId, kind: block.kind, name: block.title }];
    return [];
  });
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
  let chat: PeerChat = { error: "", name: "", lines: [], charts: [] };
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
    const charts: PeerChat["charts"] = [];
    chat = {
      error: "",
      name: conversation?.peerBotName ?? "",
      charts,
      lines: (conversation?.messages ?? []).map((message, index) => {
        const blocks = message.blocks ?? [];
        return {
          id: `${message.messageId}:${index}`,
          mine: message.direction === "sent",
          text: message.text.trim(),
          attachments: attachments(blocks),
          charts: blocks.flatMap((block, blockIndex) => {
            if (block.kind !== "chart") return [];
            const chartId = `peer:${message.messageId}:${blockIndex}`;
            charts.push({ id: chartId, payload: JSON.stringify(block) });
            return [{ id: chartId, name: block.name }];
          }),
        };
      }),
    };
  });
  return { ...chat, error: answer.error };
}
