import { describe, expect, it } from "vitest";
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
