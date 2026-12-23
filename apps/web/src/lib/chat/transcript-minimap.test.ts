import type { ThreadMessage } from "@rakazo/contracts";
import { expect, it } from "vitest";
import {
  activeMinimapItemId,
  buildMinimapItems,
  minimapFitsViewport,
  syncProportionalScrollTop,
} from "./transcript-minimap";

function message(id: string, role: "user" | "bot", text: string): ThreadMessage {
  return {
    id,
    threadId: "thread-1",
    seq: Number(id.replace(/\D/g, "")) || 1,
    role,
    createdAt: "2026-08-16T00:00:01.000Z",
    blocks: [{ kind: "text", text }],
  };
}

const textPreview = (msg: ThreadMessage) =>
  msg.blocks.map((block) => (block.kind === "text" ? block.text : "")).join(" ");

it("indexes user turns once a conversation reaches three prompts and compacts long labels", () => {
  const short = [
    message("m1", "user", "First"),
    message("m2", "bot", "Reply 1"),
    message("m3", "user", "Second"),
  ];
  expect(buildMinimapItems(short, textPreview)).toEqual([]);

  const longText = `  Explain\n\n  ${"a".repeat(220)}  `;
  const multi = [
    message("m1", "user", "First question"),
    message("m2", "bot", "Answer one"),
    message("m3", "user", longText),
    message("m4", "bot", "Answer two"),
    message("m5", "user", "Third question"),
  ];
  const items = buildMinimapItems(multi, textPreview);
  expect(items.map((item) => item.id)).toEqual(["m1", "m3", "m5"]);
  expect(items[1]!.label.endsWith("…")).toBe(true);
  expect(items[1]!.label.length).toBeLessThanOrEqual(160);
  expect(items[1]!.label).not.toContain("\n");
});

it("falls back to bot turns when a thread has no user messages", () => {
  const botOnly = [
    message("b1", "bot", "Morning summary"),
    message("b2", "bot", "Midday check"),
    message("b3", "bot", "Evening wrap"),
  ];
  expect(buildMinimapItems(botOnly, textPreview)).toEqual([
    { id: "b1", label: "Morning summary" },
    { id: "b2", label: "Midday check" },
    { id: "b3", label: "Evening wrap" },
  ]);
});

it("checks width and vertical overflow before showing the minimap", () => {
  expect(minimapFitsViewport({ clientWidth: 640, clientHeight: 700, scrollHeight: 1600 })).toBe(
    false,
  );
  expect(minimapFitsViewport({ clientWidth: 960, clientHeight: 700, scrollHeight: 740 })).toBe(
    false,
  );
  expect(minimapFitsViewport({ clientWidth: 960, clientHeight: 700, scrollHeight: 1200 })).toBe(
    true,
  );
});

it("tracks the anchored visible turn and snaps to the last turn at the bottom", () => {
  const items = [
    { id: "m1", label: "One" },
    { id: "m2", label: "Two" },
    { id: "m3", label: "Three" },
  ];
  const rect = () => ({ top: 100 }) as DOMRect;

  expect(
    activeMinimapItemId(
      { scrollTop: 300, scrollHeight: 2000, clientHeight: 600, getBoundingClientRect: rect },
      items,
      (id) => ({ m1: -200, m2: 180, m3: 640 })[id] ?? null,
    ),
  ).toBe("m2");

  expect(
    activeMinimapItemId(
      { scrollTop: 1400, scrollHeight: 2000, clientHeight: 600, getBoundingClientRect: rect },
      items,
      (id) => ({ m1: -900, m2: 120, m3: 480 })[id] ?? null,
    ),
  ).toBe("m3");

  expect(
    activeMinimapItemId(
      { scrollTop: 0, scrollHeight: 2000, clientHeight: 600, getBoundingClientRect: rect },
      items,
      (id) => ({ m1: 300, m2: 700, m3: 1100 })[id] ?? null,
    ),
  ).toBe("m1");
});

it("maps list scroll progress proportionally onto the tick strip", () => {
  expect(
    syncProportionalScrollTop(
      { scrollTop: 150, scrollHeight: 500, clientHeight: 200 },
      { scrollHeight: 300, clientHeight: 200 },
    ),
  ).toBe(50);
  expect(
    syncProportionalScrollTop(
      { scrollTop: 0, scrollHeight: 200, clientHeight: 200 },
      { scrollHeight: 300, clientHeight: 200 },
    ),
  ).toBeNull();
});
