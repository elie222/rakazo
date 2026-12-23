import type {
  BoardSuggestion,
  BoardSuggestionConfig,
  BoardSuggestionResolve,
  Bot,
  Connection,
  TicketPriority,
} from "@rakazo/contracts";
import { useState } from "react";

/** The web and native setup forms select the same private bots and personal accounts. */
export type BoardSuggestionSetupProps = {
  saved: BoardSuggestionConfig | null;
  bots: Bot[];
  connections: Connection[];
};
export function useBoardSuggestionSetup({ saved, bots, connections }: BoardSuggestionSetupProps) {
  const privateBots = bots.filter((bot) => bot.conversationMode === "private" && !bot.archivedAt);
  const available = connections.filter((row) => row.status === "connected" && !row.organization);
  const [botId, setBot] = useState(saved?.botId ?? privateBots[0]?.id ?? "");
  const [connectionIds, setConnections] = useState(saved?.connectionIds ?? []);
  const selected = connectionIds.filter((id) => available.some((row) => row.id === id));
  function toggleConnection(id: string, checked: boolean) {
    setConnections((ids) =>
      checked ? [...new Set([...ids, id])] : ids.filter((value) => value !== id),
    );
  }
  const input: BoardSuggestionConfig = { botId, connectionIds: selected, enabled: true };
  return {
    privateBots,
    available,
    botId,
    setBot,
    connectionIds,
    toggleConnection,
    canEnable: privateBots.some((bot) => bot.id === botId) && selected.length <= 10,
    input,
  };
}

/** Both clients make exactly the same acceptance request; assignment is optional. */
export function useBoardSuggestionEdit(suggestion: BoardSuggestion, bots: Bot[]) {
  const [title, setTitle] = useState(suggestion.title);
  const [description, setDescription] = useState(suggestion.description);
  const [owner, setOwner] = useState("");
  const [priority, setPriority] = useState<TicketPriority>(suggestion.priority);
  const ownerBots = bots.filter((bot) => bot.conversationMode !== "private" && !bot.archivedAt);
  const input: BoardSuggestionResolve = {
    id: suggestion.id,
    action: "accept",
    title,
    description,
    priority,
    ...(owner ? { assigneeBotId: owner } : {}),
  };
  return {
    title,
    setTitle,
    description,
    setDescription,
    owner,
    setOwner,
    priority,
    setPriority,
    ownerBots,
    canAccept: Boolean(title.trim() && description.trim()),
    input,
  };
}
