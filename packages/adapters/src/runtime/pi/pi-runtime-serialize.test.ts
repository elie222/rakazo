import { describe, expect, it } from "vitest";
import { serializeToolResult } from "./tools/pi-runtime-tool-result.js";

describe("serializeToolResult", () => {
  const skill = {
    name: "large-skill",
    description: "Large skill",
    source: "user",
    readOnly: false,
    content: `---\nname: large-skill\n---\n${"1. Step kept for skill_update.\n".repeat(600)}`,
  };

  it.each(["current", "retrieval"] as const)(
    "keeps a large native Composio result whole when the deployment opts in (%s strategy)",
    (strategy) => {
      const mail = { subject: "Long thread", body: "x".repeat(20_000) };
      const whole = serializeToolResult(
        mail,
        strategy,
        "COMPOSIO_GMAIL_FETCH_EMAILS",
        {},
        undefined,
        undefined,
        true,
      );
      expect(JSON.parse(whole)).toEqual(mail);
      const shortened = serializeToolResult(mail, strategy, "COMPOSIO_GMAIL_FETCH_EMAILS", {});
      expect(shortened.length).toBeLessThan(20_000);
    },
  );

  it.each(["current", "retrieval"] as const)(
    "returns a large skill read verbatim with the %s strategy",
    (strategy) => {
      const text = serializeToolResult(skill, strategy, "skill_read", { name: skill.name });
      expect(text.length).toBeGreaterThan(12_000);
      expect(JSON.parse(text)).toEqual(skill);
    },
  );

  it.each(["current", "retrieval"] as const)(
    "keeps a full child read and its version with %s context",
    (strategy) => {
      const listing = {
        bot: { id: "child", instructionsVersion: "v2", instructions: "x".repeat(20_000) },
        bots: [],
        groups: [],
        sections: [],
        truncated: false,
      };
      expect(
        JSON.parse(serializeToolResult(listing, strategy, "list_fleet", { bot_id: "child" })),
      ).toEqual(listing);
    },
  );

  it.each(["current", "retrieval"] as const)(
    "passes every page of a settings read whole with the %s strategy",
    (strategy) => {
      const settingsPage = (instructions: string, offset: number, next: number | null) => ({
        name: "Bot",
        description: "",
        instructions,
        instructionsLength: 19_000,
        instructionsOffset: offset,
        instructionsNextOffset: next,
        avatar: "#8B5CF6",
        notifyOnFinish: false,
        dailyCheckIns: false,
        model: "Test Model (default)",
        thinkingLevel: "default",
        readAloud: false,
        voice: "default",
        models: [{ provider: "Test", ids: ["test/model-a", "test/model-b"], more: 3 }],
        thinkingLevels: ["low", "medium", "high"],
      });
      const text = "x".repeat(19_000);
      const pages = [
        settingsPage(text.slice(0, 8_000), 0, 8_000),
        settingsPage(text.slice(8_000, 16_000), 8_000, 16_000),
        settingsPage(text.slice(16_000), 16_000, null),
      ];
      for (const page of pages) {
        const serialized = serializeToolResult(page, strategy, "update_bot", {
          ...(page.instructionsOffset > 0 ? { instructions_offset: page.instructionsOffset } : {}),
        });
        expect(JSON.parse(serialized)).toEqual(page);
        expect(serialized.length).toBeLessThan(12_000);
      }
      expect(pages.map((page) => page.instructions).join("")).toBe(text);
    },
  );

  it("returns an opted-in MCP result verbatim", () => {
    const message = {
      body: `${"x".repeat(8_000)}https://sessions.example.test/join/abc${"y".repeat(8_000)}`,
    };
    const text = serializeToolResult(
      message,
      "retrieval",
      "mcp__mail__get_message",
      {},
      {
        ids: ["srv_mail"],
        slugs: ["mail"],
      },
    );
    expect(JSON.parse(text)).toEqual(message);
  });

  it("still bounds other large tool results", () => {
    const text = serializeToolResult({ output: "x".repeat(20_000) }, "current", "shell", {});
    expect(text.length).toBeLessThan(20_000);
  });

  it.each([undefined, "Shortened; read the rest with read_tool_result."])(
    "keeps a long list valid, counted and pageable (recovery notice: %s)",
    (notice) => {
      const page = {
        items: Array.from({ length: 400 }, (_, index) => ({
          id: `rec_${index}`,
          name: `Customer ${index}`,
          status: "active",
          tags: ["a", "b"],
        })),
        nextCursor: "next-page",
      };
      const read = (result: unknown) => {
        const text = serializeToolResult(
          result,
          undefined,
          "list_customers",
          {},
          undefined,
          () => notice,
        );
        expect(text.length).toBeLessThanOrEqual(12_000);
        expect(text.startsWith(notice ?? "{")).toBe(true);
        return JSON.parse(notice ? text.slice(notice.length + 1) : text);
      };
      const mcp = read({
        content: [{ type: "text", text: JSON.stringify(page) }],
        structuredContent: page,
      });
      for (const copy of [read(page), JSON.parse(mcp.content[0].text), mcp.structuredContent]) {
        expect(copy.nextCursor).toBe("next-page");
        expect(copy.items[0]).toEqual(page.items[0]);
        expect(copy.items.at(-1)).toEqual(page.items.at(-1));
        const marker = copy.items.find((item: object) => "contextOmittedItems" in item);
        expect(copy.items.length - 1 + marker.contextOmittedItems).toBe(400);
      }
    },
  );
});
