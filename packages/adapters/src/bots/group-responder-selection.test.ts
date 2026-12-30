import { afterEach, describe, expect, it, vi } from "vitest";
import { selectGroupResponders } from "./group-responder-selection.js";

const candidates = [
  { id: "bot-backend", name: "Backend", description: "Database and APIs" },
  { id: "bot-design", name: "Designer", description: "UX and layout" },
  { id: "bot-qa", name: "QA", description: "Testing" },
];

afterEach(() => {
  vi.useRealTimers();
});

describe("selectGroupResponders", () => {
  it("uses explicit mentions without invoking the decision model", async () => {
    const decide = vi.fn();
    const result = await selectGroupResponders({
      candidates,
      mentionedBotIds: ["bot-design", "bot-design", "bot-unknown"],
      messageText: "Check spacing",
      decide,
    });
    expect(result).toEqual({ botIds: ["bot-design"], source: "mentions" });
    expect(decide).not.toHaveBeenCalled();
  });

  it("filters decision model output to known candidate IDs and deduplicates", async () => {
    const decide = vi.fn().mockResolvedValue(["bot-backend", "bot-hallucinated", "bot-backend"]);
    const result = await selectGroupResponders({
      candidates,
      messageText: "How should we index the table?",
      recentHistory: Array.from({ length: 15 }, (_, i) => `msg-${i}`),
      decide,
    });
    expect(result).toEqual({ botIds: ["bot-backend"], source: "decision" });
    expect(decide.mock.calls[0]?.[0].recentHistory).toHaveLength(10);
  });

  it("fails open to all candidates on empty selection, error, or timeout", async () => {
    expect(
      await selectGroupResponders({
        candidates,
        messageText: "Hello team",
        decide: vi.fn().mockResolvedValue([]),
      }),
    ).toEqual({
      botIds: ["bot-backend", "bot-design", "bot-qa"],
      source: "fallback_all",
    });

    expect(
      await selectGroupResponders({
        candidates,
        messageText: "Hello team",
        decide: vi.fn().mockRejectedValue(new Error("model unavailable")),
      }),
    ).toEqual({
      botIds: ["bot-backend", "bot-design", "bot-qa"],
      source: "fallback_all",
    });

    vi.useFakeTimers();
    const promise = selectGroupResponders({
      candidates,
      messageText: "Slow routing",
      decide: vi.fn(() => new Promise<string[]>(() => undefined)),
      timeoutMs: 250,
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(await promise).toEqual({
      botIds: ["bot-backend", "bot-design", "bot-qa"],
      source: "fallback_all",
    });
  });

  it("skips the decision model for single-bot groups", async () => {
    const decide = vi.fn();
    expect(
      await selectGroupResponders({
        candidates: [candidates[0]!],
        messageText: "Hi",
        decide,
      }),
    ).toEqual({ botIds: ["bot-backend"], source: "fallback_all" });
    expect(decide).not.toHaveBeenCalled();
  });
});
