import type { ConnectorTool } from "@rakazo/adapter-kit";
import { BoardSuggestionDraft, isBoardSuggestionRun } from "@rakazo/contracts";
import { z } from "zod";
import { filterStrategicInitiativeTools } from "../routines/strategic-initiative.js";
import { suggestionConnectorCandidate } from "./board-suggestions.js";

export const BOARD_SUGGEST_TOOL: ConnectorTool = {
  name: "ticket_suggest",
  description:
    "Save a private task suggestion for user review. This does not create a task or start work. Use a stable source key and an evidenced reason; never store secrets.",
  inputSchema: z.toJSONSchema(BoardSuggestionDraft),
};

export const BOARD_SUGGEST_READ_TOOLS = new Set(["scratchpad_list", "board_tickets", "ticket_get"]);

export function boardSuggestionTools(
  run: { trigger: string; clientNonce?: string | null },
  enabled: boolean,
  builtins: ConnectorTool[],
  connectorTools: ConnectorTool[],
  connections: Array<{ id: string; connectorId: string; provider: string }>,
) {
  if (!isBoardSuggestionRun(run))
    return {
      strategicBuiltins: filterStrategicInitiativeTools(builtins, {
        trigger: run.trigger,
        clientNonce: run.clientNonce,
      }),
      strategicConnectorTools: filterStrategicInitiativeTools(connectorTools, {
        trigger: run.trigger,
        clientNonce: run.clientNonce,
      }),
    };
  const selected = connections.map((row) => ({
    id: row.id,
    connectorId: row.connectorId,
    externalId: row.provider,
  }));
  return {
    strategicBuiltins: enabled
      ? [...builtins.filter((tool) => BOARD_SUGGEST_READ_TOOLS.has(tool.name)), BOARD_SUGGEST_TOOL]
      : [],
    strategicConnectorTools: enabled
      ? connectorTools.filter((tool) => suggestionConnectorCandidate(tool, selected))
      : [],
  };
}
