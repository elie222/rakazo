// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Dictation } from "./dictation";

describe("Dictation non-fallback error cleanup", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("releases SpeechRecognition event handlers on non-fallback errors", async () => {
    const instances: Array<{
      onresult: ((event: unknown) => void) | null;
      onerror: ((event: { error: string }) => void) | null;
      onend: (() => void) | null;
      start(): void;
      stop(): void;
      abort(): void;
    }> = [];
    vi.stubGlobal(
      "SpeechRecognition",
      class {
        onresult: ((event: unknown) => void) | null = null;
        onerror: ((event: { error: string }) => void) | null = null;
        onend: (() => void) | null = null;
        constructor() {
          instances.push(this);
        }
        start() {}
        stop() {}
        abort() {}
      },
    );
    vi.stubGlobal("navigator", { language: "en-US", userAgent: "Mozilla/5.0 Chrome/141" });

    const dictation = new Dictation();
    await dictation.listen({ mode: "hold", onFinal: () => undefined });
    instances[0]?.onerror?.({ error: "not-allowed" });

    expect(dictation.state.error).toBe("Dictation failed: not-allowed");
    expect(instances[0]?.onresult).toBeNull();
    expect(instances[0]?.onerror).toBeNull();
    expect(instances[0]?.onend).toBeNull();
  });
});
