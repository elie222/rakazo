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

it("tracks the anchored visible turn via binary search and snaps to the last turn at bottom", () => {
  const mounted = [
    { id: "m1", top: -200 },
    { id: "m2", top: 180 },
    { id: "m3", top: 640 },
  ];
  const rect = () => ({ top: 100 }) as DOMRect;

  expect(
    activeMinimapItemId(
      { scrollTop: 300, scrollHeight: 2000, clientHeight: 600, getBoundingClientRect: rect },
      mounted,
      (entry) => entry.top,
      "m3",
    ),
  ).toBe("m2");

  expect(
    activeMinimapItemId(
      { scrollTop: 1400, scrollHeight: 2000, clientHeight: 600, getBoundingClientRect: rect },
      mounted,
      (entry) => entry.top,
      "m3",
    ),
  ).toBe("m3");

  expect(
    activeMinimapItemId(
      { scrollTop: 0, scrollHeight: 2000, clientHeight: 600, getBoundingClientRect: rect },
      [
        { id: "m1", top: 300 },
        { id: "m2", top: 700 },
        { id: "m3", top: 1100 },
      ],
      (entry) => entry.top,
      "m3",
    ),
  ).toBe("m1");

  // Large threads measure only O(log n) rows instead of scanning every earlier turn.
  const many = Array.from({ length: 500 }, (_, i) => ({ id: `m${i}`, top: i * 120 - 45_000 }));
  let reads = 0;
  const active = activeMinimapItemId(
    { scrollTop: 45_000, scrollHeight: 60_000, clientHeight: 600, getBoundingClientRect: rect },
    many,
    (entry) => {
      reads += 1;
      return entry.top;
    },
    "m499",
  );
  expect(active).toBe("m376");
  expect(reads).toBeLessThanOrEqual(10);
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
