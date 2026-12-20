import type { Context } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { projectReplayedToolResults } from "./replayed-tool-results.js";
import { shortenToolResultPage, ToolResultRecovery } from "./tool-result-recovery.js";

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

const recoveryPage = (text: string) =>
  JSON.stringify({ untrusted: true, text, offset: 0, nextOffset: text.length });

const escapes = [
  [String.raw`\"`, 1],
  [String.raw`\\`, 1],
  [String.raw`\u00e4`, 3],
  [String.raw`\ud83d\ude00`, 6],
] as const;

it.each(escapes)("shortens a page before the complete escape %s", (sequence, cut) => {
  const prefix = '{"text":"' + "a".repeat(150);
  const source = recoveryPage(prefix + sequence + 'after"}');
  const budget = Buffer.byteLength(recoveryPage(prefix + sequence.slice(0, cut)));
  const page = JSON.parse(shortenToolResultPage(source, budget)!);
  expect(page.text).toBe(prefix);
  expect(page.nextOffset).toBe(prefix.length);
});

it.each(escapes)("reads the rest of the result from the complete escape %s", (sequence, cut) => {
  const recovery = new ToolResultRecovery();
  const head = '{"text":"' + "a".repeat(4_000);
  const padding = 4_096 - Buffer.byteLength(recoveryPage(head + sequence.slice(0, cut)));
  const prefix = head + "a".repeat(padding);
  const source = prefix + sequence + 'tail"}';
  expect(() => JSON.parse(source)).not.toThrow();
  recovery.offer("call", source);
  const id = /id "([^"]+)"/.exec(recovery.notice("call", source) ?? "")?.[1];
  const first = JSON.parse(recovery.read({ id }));
  expect(first.text).toBe(prefix);
  expect(first.nextOffset).toBe(prefix.length);
  const next = JSON.parse(recovery.read({ id, offset: first.nextOffset }));
  expect(next.nextOffset).toBeUndefined();
  expect(first.text + next.text).toBe(source);
  expect(JSON.parse(recovery.read({ id, offset: prefix.length + cut })).error).toContain(
    "Invalid offset",
  );
});

it("distinguishes literal backslashes from Unicode escapes across the lookback boundary", () => {
  const recovery = new ToolResultRecovery();
  const prefix = "a".repeat(150);
  const text = prefix + "\\".repeat(20) + "u1234" + "\\".repeat(21) + "u1234";
  recovery.offer("call", text);
  const id = /id "([^"]+)"/.exec(recovery.notice("call", text) ?? "")?.[1];
  const read = (offset: number) => JSON.parse(recovery.read({ id, offset }));
  expect(read(prefix.length + 18).text).toBe(text.slice(prefix.length + 18));
  expect(read(prefix.length + 19).error).toContain("Invalid offset");
  expect(read(prefix.length + 21).text).toBe(text.slice(prefix.length + 21));
  expect(read(text.length - 4).error).toContain("Invalid offset");
});
