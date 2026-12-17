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

describe("recovery across runtime restoration", () => {
  it("preserves recovery IDs and text across serialization", () => {
    const original = new ToolResultRecovery();
    const text = "Independent evidence. ".repeat(100);
    original.offer("call", text);
    const notice = original.notice("call", text);
    const id = /id "([^"]+)"/.exec(notice ?? "")?.[1];

    expect(id).toBeDefined();

    const restored = new ToolResultRecovery(
      [],
      JSON.parse(JSON.stringify(original.snapshot())),
    );

    expect(JSON.parse(restored.read({ id })).text).toBe(text);
  });

  it("enforces the retention budget across restored attempts", () => {
    const original = new ToolResultRecovery();
    const text = "x".repeat(1_000_000);

    for (const callId of ["one", "two", "three", "four"]) {
      original.offer(callId, text);
      expect(original.notice(callId, text)).toBeDefined();
    }

    const restored = new ToolResultRecovery([], original.snapshot());
    restored.offer("five", text);

    expect(restored.notice("five", text)).toBeUndefined();
    expect(restored.snapshot().entries).toHaveLength(4);
  });

  it("ignores malformed and oversized restored entries", () => {
    const restored = new ToolResultRecovery([], {
      version: 1,
      entries: [
        { id: "invalid", text: "invalid identifier" },
        { id: "abcdefghijkl", text: "x".repeat(1_000_001) },
        { id: "mnopqrstuvwx", text: "valid evidence" },
      ],
    });

    expect(restored.snapshot().entries).toEqual([
      { id: "mnopqrstuvwx", text: "valid evidence" },
    ]);
  });
});

describe("restored recovery source isolation", () => {
  it("only restores evidence from available sources", () => {
    const original = new ToolResultRecovery();
    const allowed = "a".repeat(64);
    const removed = "b".repeat(64);
    const text = "Independent evidence. ".repeat(100);

    original.offer("allowed", text, allowed);
    original.notice("allowed", text);

    original.offer("removed", text, removed);
    original.notice("removed", text);

    original.offer("unbound", text);
    original.notice("unbound", text);

    const restored = new ToolResultRecovery(
      [],
      original.snapshot(),
      new Set([allowed]),
    );

    expect(restored.snapshot().entries).toEqual(
      original.snapshot().entries.filter((entry) => entry.source === allowed),
    );
  });

  it("rejects all saved evidence when no sources remain available", () => {
    const original = new ToolResultRecovery();
    const text = "Independent evidence. ".repeat(100);

    original.offer("call", text, "a".repeat(64));
    original.notice("call", text);

    const restored = new ToolResultRecovery(
      [],
      original.snapshot(),
      new Set(),
    );

    expect(restored.snapshot().entries).toEqual([]);
  });
});
