import { describe, expect, it } from "vitest";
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
