import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatPreflightLookupBlock,
  PREFLIGHT_LOOKUP_MAX_CHARS,
  PREFLIGHT_LOOKUP_TIMEOUT_MS,
  runPreflightLookup,
  shouldRunPreflightLookup,
} from "./preflight-lookup.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("shouldRunPreflightLookup", () => {
  it("allows only fresh person-sent turns with non-empty text", () => {
    expect(shouldRunPreflightLookup({ trigger: "user", messageText: "Who is on call?" })).toBe(
      true,
    );
    expect(shouldRunPreflightLookup({ trigger: "follow_up", messageText: "And Friday?" })).toBe(
      true,
    );
    expect(shouldRunPreflightLookup({ trigger: "user", messageText: "   " })).toBe(false);
    expect(shouldRunPreflightLookup({ trigger: "user", messageText: "hi", isResume: true })).toBe(
      false,
    );
    expect(
      shouldRunPreflightLookup({ trigger: "user", messageText: "hi", isCompaction: true }),
    ).toBe(false);
    expect(shouldRunPreflightLookup({ trigger: "routine", messageText: "daily" })).toBe(false);
    expect(shouldRunPreflightLookup({ trigger: "webhook", messageText: "event" })).toBe(false);
    expect(shouldRunPreflightLookup({ trigger: "bot_message", messageText: "ping" })).toBe(false);
  });
});

describe("formatPreflightLookupBlock", () => {
  it("omits empty output and wraps non-empty text as untrusted data", () => {
    expect(formatPreflightLookupBlock("facts", "   ")).toBeNull();
    const formatted = formatPreflightLookupBlock('facts"1', "Project Apollo launches Monday.");
    expect(formatted?.truncated).toBe(false);
    expect(formatted?.block).toContain('<preflight_lookup tool="facts&quot;1" trust="untrusted">');
    expect(formatted?.block).toContain("Project Apollo launches Monday.");
    expect(formatted?.block).toContain("</preflight_lookup>");
  });

  it("caps output at maxChars without splitting surrogate pairs", () => {
    const text = `${"a".repeat(PREFLIGHT_LOOKUP_MAX_CHARS - 1)}😀tail`;
    const formatted = formatPreflightLookupBlock("facts", text);
    expect(formatted?.truncated).toBe(true);
    expect(formatted?.text.length).toBe(PREFLIGHT_LOOKUP_MAX_CHARS - 1);
    expect(formatted?.block).toContain("[truncated]");
  });
});

describe("runPreflightLookup", () => {
  it("returns untrusted block on non-empty result", async () => {
    const invoke = vi.fn().mockResolvedValue("Meeting with Maya at 14:00.");
    const result = await runPreflightLookup({
      toolName: "calendar_lookup",
      turn: { trigger: "user", messageText: "  What is next?  " },
      invoke,
    });
    expect(invoke).toHaveBeenCalledWith("What is next?", expect.any(AbortSignal));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.block).toContain("Meeting with Maya at 14:00.");
    }
  });

  it("skips routines without invoking the tool", async () => {
    const invoke = vi.fn();
    const result = await runPreflightLookup({
      toolName: "facts",
      turn: { trigger: "routine", messageText: "run check" },
      invoke,
    });
    expect(result).toEqual({ ok: false, reason: "skipped", text: "" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("times out cleanly after PREFLIGHT_LOOKUP_TIMEOUT_MS and aborts the signal", async () => {
    vi.useFakeTimers();
    let aborted = false;
    const invoke = vi.fn(
      (_query: string, signal: AbortSignal) =>
        new Promise<string>(() => {
          signal.addEventListener("abort", () => {
            aborted = true;
          });
        }),
    );

    const promise = runPreflightLookup({
      toolName: "facts",
      turn: { trigger: "user", messageText: "slow query" },
      invoke,
    });
    await vi.advanceTimersByTimeAsync(PREFLIGHT_LOOKUP_TIMEOUT_MS);
    const result = await promise;
    expect(aborted).toBe(true);
    expect(result).toEqual({ ok: false, reason: "timeout", text: "" });
  });

  it("swallows invocation errors and empty results so the turn proceeds", async () => {
    expect(
      await runPreflightLookup({
        toolName: "facts",
        turn: { trigger: "user", messageText: "nothing" },
        invoke: vi.fn().mockResolvedValue("  "),
      }),
    ).toEqual({ ok: false, reason: "empty", text: "" });

    expect(
      await runPreflightLookup({
        toolName: "facts",
        turn: { trigger: "user", messageText: "boom" },
        invoke: vi.fn().mockRejectedValue(new Error("mcp offline")),
      }),
    ).toEqual({ ok: false, reason: "error", text: "", error: "mcp offline" });
  });
});
