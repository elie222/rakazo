import { describe, expect, it } from "vitest";
import type { MobileMessage } from "../api/mobile-types";
import { messageRowLayout } from "./message-row-layout";

const layout = (blocks: MobileMessage["blocks"]) =>
  messageRowLayout(blocks, { inGroup: false, columnWidth: 390 });

describe("messageRowLayout", () => {
  it("lets a message from another bot span the column so its line centers", () => {
    const row = layout([
      { kind: "bot_message_received", fromBotId: "b", fromBotName: "Research", text: "Done" },
    ]);
    expect(row.width).toBe("100%");
    expect(row.menuFullWidth).toBe(true);
  });

  it.each<MobileMessage["blocks"][number]>([
    { kind: "subagent", agentId: "a", name: "skeptic", task: "Check", status: "completed" },
    {
      kind: "cloud_agent",
      agentId: "c",
      title: "Task",
      url: "https://example.test",
      status: "finished",
    },
  ])("gives a $kind card a definite width inside the iOS menu", (block) => {
    const row = layout([block]);
    expect(row.width).toBe("90%");
    expect(row.menuFullWidth).toBe(true);
    expect(row.menuMaxWidth).toBeGreaterThan(300);
  });

  it("keeps an ordinary text bubble to its content", () => {
    expect(layout([{ kind: "text", text: "Hi" }]).menuFullWidth).toBe(false);
  });
});
