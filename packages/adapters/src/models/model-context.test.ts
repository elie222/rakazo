import { MODEL_CONTEXT_TOO_SMALL_ERROR } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { selectBuiltinToolsForRun } from "../runs/tools/run-tool-selection.js";
import { estimateContextTokens, selectContext } from "../runtime/context/context-selection.js";
import { resolveCompletionMaxTokens } from "../runtime/pi/pi-runtime-limits.js";
import { deferredToolsSection } from "../runtime/runtime.prompt.js";
import { deferredToolsNameIndex, partitionTools } from "../tools/builtin-tool-bridge.js";

const instructions = [
  "You are a helpful assistant for a small bakery. Answer customer questions about opening hours, prices, allergens and custom cake orders. Keep replies short and friendly, and never promise a delivery time you cannot confirm.",
  "When someone asks for a custom cake, collect the date they need it, the number of guests, any dietary restrictions, and the flavor they prefer. Repeat the details back before you save the order, and ask them to confirm.",
  "Every morning, check the shared inventory sheet and tell the team which ingredients are running low. Draft a reorder message but do not send it until someone on the team approves it.",
].join("\n\n");

function typicalBotBudget(contextWindow: number) {
  // A run lists its core tools in full and only names the ones find_tool can load.
  const { listed, deferred } = partitionTools(
    selectBuiltinToolsForRun({
      historyRetrievalEnabled: true,
      graphicalToolsAllowed: false,
      groupId: null,
      trigger: "user",
      semanticMemoryEnabled: false,
      messagingChannelRun: false,
    }),
  );
  const tools = listed.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
  }));
  return {
    contextWindow,
    // A reasoning model reserves the most output room.
    outputReserve: resolveCompletionMaxTokens(undefined, undefined, undefined, true, contextWindow),
    systemPrompt: `${instructions}\n\n${deferredToolsSection(deferredToolsNameIndex(deferred))}`,
    tools,
  };
}

describe("model context budget", () => {
  it("fits a typical bot's instructions and tools in a 32k window", () => {
    const budget = typicalBotBudget(32_768);
    // Counting bytes as tokens would refuse models that have room.
    expect(Buffer.byteLength(JSON.stringify(budget.tools), "utf8")).toBeGreaterThan(
      2 * estimateContextTokens(budget.tools),
    );
    const selected = selectContext(
      [{ role: "user", content: "Do you have gluten-free cakes this weekend?" }],
      { budget, strategy: "current" },
    );
    expect(selected.messages).toHaveLength(1);
    expect(selected.estimatedInputTokens).toBeLessThan(budget.contextWindow - budget.outputReserve);
  });

  it("still refuses a window half the size of the listed tools", () => {
    const toolTokens = estimateContextTokens(typicalBotBudget(32_768).tools);
    expect(() =>
      selectContext([{ role: "user", content: "hi" }], {
        budget: typicalBotBudget(Math.floor(toolTokens / 2)),
        strategy: "current",
      }),
    ).toThrow(MODEL_CONTEXT_TOO_SMALL_ERROR);
  });
});
