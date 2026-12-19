import type { Context } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { projectReplayedToolResults } from "./replayed-tool-results.js";
import { ToolResultRecovery } from "./tool-result-recovery.js";

describe("connector result retention limits", () => {
  it("counts the per-result limit in UTF-8 bytes", () => {
    const recovery = new ToolResultRecovery();
    const text = "🧪".repeat(250_001);
    recovery.offer("large", text);
    expect(recovery.notice("large", text)).toBeUndefined();
  });

  it("keeps outstanding references when the attempt reaches the retention limit", () => {
    const recovery = new ToolResultRecovery();
    const text = "🧪".repeat(250_000);
    for (const callId of ["one", "two", "three", "four", "over-budget"]) {
      recovery.offer(callId, text);
      recovery.notice(callId, text);
    }
    expect(recovery.notice("one")).toBeDefined();
    expect(recovery.notice("four")).toBeDefined();
    expect(recovery.notice("over-budget")).toBeUndefined();
  });

  it("saves room for shortened results when many earlier results fit", () => {
    const recovery = new ToolResultRecovery();
    const small = "x".repeat(10_000);
    for (let call = 0; call < 400; call++) recovery.offer(String(call), small);
    const long = "🧪".repeat(250_000);
    recovery.offer("long", long);
    expect(recovery.notice("long", long)).toBeDefined();
  });
});

it("lets the bot recover from an offset beyond the retained text", () => {
  const recovery = new ToolResultRecovery();
  const text = "Comment evidence. ".repeat(100);
  recovery.offer("comment", text);
  const notice = recovery.notice("comment", text);
  const id = /id "([^"]+)"/.exec(notice ?? "")?.[1];
  expect(id).toBeDefined();
  expect(JSON.parse(recovery.read({ id, offset: text.length + 1 })).error).toContain(
    "Invalid offset",
  );
  expect(JSON.parse(recovery.read({ id })).text).toBe(text);
});

it("bounds replayed JSON while leaving live results and stored history intact", () => {
  const source = JSON.stringify({ records: "Synthetic records. ".repeat(1_850) });
  const result = (toolCallId: string, value: string, history: boolean, toolName = "connector") =>
    ({
      role: "toolResult",
      toolName,
      toolCallId,
      content: [{ type: "text", text: value }],
      timestamp: 0,
      isError: false,
      rakazoHistory: history,
    }) as Context["messages"][number];
  const old = result("old", source, true);
  const recent = result("recent", "Short result", true);
  const live = result("live", source, false);
  const exact = result("exact", source, true, "mcp__test__files");
  const user = { role: "user", content: "Current question", timestamp: 0 } as const;
  const context = { messages: [old, recent, exact, user, live] };
  const servers = { ids: [], slugs: ["test"] };
  const recovery = new ToolResultRecovery();
  const projected = projectReplayedToolResults(context, recovery, 8192, servers);
  expect(projected.messages.slice(1)).toEqual(context.messages.slice(1));
  expect(context.messages[0]).toBe(old);
  const older = projected.messages[0];
  if (older?.role !== "toolResult" || older.content[0]?.type !== "text")
    throw new Error("Missing replay notice");
  expect(older.toolCallId).toBe("old");
  expect(Buffer.byteLength(older.content[0].text)).toBeLessThan(150);
  const id = /id "([^"]+)"/.exec(older.content[0].text)?.[1];
  expect(id).toBeDefined();
  expect(projectReplayedToolResults(context, recovery, 8192, servers)).toEqual(projected);
  expect(JSON.parse(new ToolResultRecovery().read({ id }))).toHaveProperty("error");
  let rebuilt = "";
  for (let page = 0; page < 20; page++) {
    const next = JSON.parse(recovery.read({ id, offset: rebuilt.length }));
    rebuilt += next.text;
    if (next.nextOffset === undefined) break;
    expect(next.nextOffset).toBe(rebuilt.length);
  }
  expect(rebuilt).toBe(source);
});

it("keeps replayed native Composio results whole only when the deployment opts in", () => {
  const source = JSON.stringify({ body: "Synthetic mail. ".repeat(2_000) });
  const message = {
    role: "toolResult",
    toolName: "COMPOSIO_GMAIL_FETCH_EMAILS",
    toolCallId: "mail",
    content: [{ type: "text", text: source }],
    timestamp: 0,
    isError: false,
    rakazoHistory: true,
  } as Context["messages"][number];
  const context = { messages: [message] };
  const recovery = new ToolResultRecovery();
  expect(projectReplayedToolResults(context, recovery, 1, undefined, true)).toEqual(context);
  const bounded = projectReplayedToolResults(context, recovery, 1, undefined, false);
  expect(bounded.messages[0]).not.toEqual(message);
  expect(JSON.stringify(bounded.messages[0])).not.toContain("Synthetic mail. Synthetic mail.");
});
