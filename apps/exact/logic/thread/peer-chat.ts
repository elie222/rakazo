import type { MessageBlock } from "@rakazo/contracts";
import { diningTextLines, loadPeerHistory, peerConversations } from "@rakazo/core/thread-cards";
import type { Result, Store } from "../../app.contract.d.ts";
import { KEPT, reply, rpc, serverBase } from "../api/client.ts";
import { productCards } from "./product-cards.ts";
import { openThread } from "./thread-store.ts";

type PeerChat = Result<"peerChat">;

export type PeerChart = Extract<MessageBlock, { kind: "chart" }>;

function requestScope(store: Store) {
  return { base: serverBase(store), token: store.get(KEPT.token), space: store.get(KEPT.space) };
}

const MAX_CHART_HISTORIES = 16;
const chartHistories = new Map<
  string,
  {
    thread: ReturnType<typeof openThread>;
    epoch: number;
    scope: ReturnType<typeof requestScope>;
    charts: Map<string, PeerChart>;
  }
>();

function inScope(store: Store, scope: ReturnType<typeof requestScope>): boolean {
  const current = requestScope(store);
  return (
    current.base === scope.base && current.token === scope.token && current.space === scope.space
  );
}

export function peerChartHistory(store: Store, historyId: string) {
  const history = chartHistories.get(historyId);
  if (
    !history ||
    !inScope(store, history.scope) ||
    history.thread.historyEpoch !== history.epoch ||
    openThread("bot", history.thread.id) !== history.thread
  )
    return undefined;
  return history;
}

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
  let chat: PeerChat = { error: "", name: "", lines: [], chartHistoryId: "" };
  if (kind !== "bot" || !peerBotId) return chat;
  const scope = requestScope(store);
  const thread = openThread(kind, id);
  const epoch = thread.historyEpoch;
  const answer = await reply(async () => {
    const messages = await loadPeerHistory({
      signal: new AbortController().signal,
      loadPage: (before) =>
        rpc(
          store,
          "threads/messages",
          { botId: id, includePeerRuns: true, ...(before === undefined ? {} : { before }) },
          scope,
        ),
    });
    if (!inScope(store, scope) || thread.historyEpoch !== epoch || openThread(kind, id) !== thread)
      return;
    const conversation = peerConversations(
      messages.map((message) => ({ ...message, createdAt: message.createdAt ?? "" })),
    ).find((entry) => entry.peerBotId === peerBotId);
    const charts = new Map<string, PeerChart>();
    const lines = (conversation?.messages ?? []).map((message, index) => {
      const blocks = message.blocks ?? [];
      return {
        id: `${message.messageId}:${index}`,
        mine: message.direction === "sent",
        text: [
          message.text.trim(),
          ...blocks.flatMap((block) => diningTextLines(block, { markdown: true })),
        ]
          .filter(Boolean)
          .join("\n"),
        attachments: attachments(blocks),
        cards: blocks.flatMap<PeerChat["lines"][number]["cards"][number]>((block, blockIndex) => {
          const id = `peer:${message.messageId}:${blockIndex}`;
          if (block.kind === "products") {
            const products = productCards(id, block.items);
            return products.items.length ? [{ id, name: "", products }] : [];
          }
          if (block.kind === "chart") {
            charts.set(id, block);
            return [{ id, name: block.name, products: null }];
          }
          return [];
        }),
      };
    });
    const chartHistoryId = charts.size ? crypto.randomUUID() : "";
    if (chartHistoryId) {
      chartHistories.set(chartHistoryId, { thread, epoch, scope, charts });
      const oldest = chartHistories.keys().next().value;
      if (chartHistories.size > MAX_CHART_HISTORIES && oldest) chartHistories.delete(oldest);
    }
    chat = { error: "", name: conversation?.peerBotName ?? "", lines, chartHistoryId };
  });
  return { ...chat, error: answer.error };
}
