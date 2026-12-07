// @vitest-environment jsdom

import { deferred } from "@rakazo/core/test-async";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DictationSnapshot } from "../../../lib/calls/dictation";
import { dictation } from "../../../lib/calls/dictation";
import {
  HoldToTalkControls,
  HoldToTalkStrip,
  LOCK_DISTANCE_PX,
  TAP_MS,
  useHoldToTalk,
} from "./hold-to-talk";

vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray, ...values: unknown[]) => String.raw(parts, ...values);
  return { useLingui: () => ({ t }), Trans: ({ children }: { children: ReactNode }) => children };
});

const watchers = new Set<(snapshot: DictationSnapshot) => void>();
let onFinal: ((text: string) => void) | null = null;
let transcript = "";

function emit(snapshot: DictationSnapshot) {
  Object.assign(dictation.state, snapshot);
  for (const watcher of [...watchers]) watcher(snapshot);
}

vi.mock("../../../lib/calls/dictation", () => ({
  dictation: {
    subscribe: vi.fn((watcher: (snapshot: DictationSnapshot) => void) => {
      watchers.add(watcher);
      watcher({ status: "idle", transcript: "" });
      return () => watchers.delete(watcher);
    }),
    listen: vi.fn(async (opts: { onFinal: (text: string) => void }) => {
      onFinal = opts.onFinal;
      emit({ status: "listening", transcript: "" });
    }),
    submitHold: vi.fn(() => {
      const final = onFinal;
      onFinal = null;
      emit({ status: "idle", transcript: "" });
      if (transcript) final?.(transcript);
    }),
    stop: vi.fn(() => {
      onFinal = null;
      emit({ status: "idle", transcript: "" });
    }),
    state: { status: "listening", transcript: "" },
  },
}));

function Harness({ onText }: { onText: (text: string) => void }) {
  const talk = useHoldToTalk({ transcribe: false, onText });
  return (
    <div>
      <HoldToTalkStrip talk={talk} />
      <HoldToTalkControls talk={talk} />
    </div>
  );
}

describe("hold to talk", () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  const onText = vi.fn();
  let closeToTray: (() => void) | undefined;
  const unsubscribe = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.clearAllMocks();
    closeToTray = undefined;
    window.rakazoDesktop = {
      window: {
        onCloseToTray: (listener: () => void) => {
          closeToTray = listener;
          return unsubscribe;
        },
      },
    } as never;
    Object.assign(dictation.state, { status: "idle", transcript: "" });
    transcript = "";
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    act(() => root?.render(<Harness onText={onText} />));
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    watchers.clear();
    vi.useRealTimers();
    delete window.rakazoDesktop;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function button(name: string) {
    const found = container?.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
    if (!found) throw new Error(`Missing button: ${name}`);
    return found;
  }

  function pointer(target: Element, type: string, clientY = 400) {
    act(() => {
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientY }));
    });
  }

  function heard(text: string) {
    transcript = text;
    act(() => emit({ status: "listening", transcript: text }));
  }

  it.each(["locked", "held", "acquiring"])(
    "cancels %s composer recording on close to tray without sending audio",
    (phase) => {
      if (phase === "acquiring") vi.mocked(dictation.listen).mockImplementationOnce(async () => {});
      if (phase === "held") pointer(button("Hold to talk"), "pointerdown");
      else
        act(() =>
          button("Hold to talk").dispatchEvent(
            new MouseEvent("click", { bubbles: true, detail: 0 }),
          ),
        );
      act(() => closeToTray?.());
      expect(dictation.stop).toHaveBeenCalledWith("cancel");
      expect(container?.querySelector('[data-testid="hold-to-talk-strip"]')).toBeNull();
      act(() => vi.advanceTimersByTime(TAP_MS + 100));
      pointer(button("Hold to talk"), "pointerup");
      expect(dictation.submitHold).not.toHaveBeenCalled();
      expect(onText).not.toHaveBeenCalled();
      act(() => emit({ status: "listening", transcript: "stale" }));
      expect(container?.querySelector('[data-testid="hold-to-talk-strip"]')).toBeNull();
      act(() =>
        button("Hold to talk").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 })),
      );
      expect(dictation.listen).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["flushing", "transcribing"])(
    "keeps deliberately submitted audio while %s when closing to tray",
    (phase) => {
      act(() =>
        button("Hold to talk").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 })),
      );
      vi.mocked(dictation.submitHold).mockImplementationOnce(() => {
        if (phase === "transcribing") emit({ status: "transcribing", transcript: "submitted" });
      });
      act(() => button("Send recording").click());
      const final = onFinal;
      act(() => closeToTray?.());
      expect(dictation.stop).not.toHaveBeenCalled();
      act(() => final?.("submitted words"));
      expect(onText).toHaveBeenCalledWith("submitted words");
    },
  );

  it("does not stop unrelated dictation when the composer is idle", () => {
    act(() => closeToTray?.());
    expect(dictation.stop).not.toHaveBeenCalled();
  });

  it.each(["idle", "recording", "acquiring"])(
    "preserves the real call recorder after composer ownership=%s",
    async (ownership) => {
      const { Dictation } = await vi.importActual<typeof import("../../../lib/calls/dictation")>(
        "../../../lib/calls/dictation",
      );
      const tracks: Array<{ stop: ReturnType<typeof vi.fn> }> = [];
      const grant = deferred();
      vi.stubGlobal("navigator", {
        language: "en-US",
        mediaDevices: {
          getUserMedia: async () => {
            const track = { stop: vi.fn() };
            tracks.push(track);
            if (ownership === "acquiring" && tracks.length === 1) await grant.promise;
            return { getTracks: () => [track] };
          },
        },
      });
      vi.stubGlobal(
        "MediaRecorder",
        class {
          state = "inactive";
          onstop: (() => void) | null = null;
          start() {
            this.state = "recording";
          }
          stop() {
            this.state = "inactive";
            this.onstop?.();
          }
        },
      );
      vi.stubGlobal(
        "AudioContext",
        class {
          state = "running";
          createMediaStreamSource() {
            return { connect() {} };
          }
          createAnalyser() {
            return { fftSize: 2048, getByteTimeDomainData: (data: Uint8Array) => data.fill(128) };
          }
          close() {
            return Promise.resolve();
          }
        },
      );
      const engine = new Dictation();
      const detach = engine.subscribe(emit);
      let composerListening: Promise<void> | undefined;
      try {
        if (ownership !== "idle") {
          vi.mocked(dictation.listen).mockImplementationOnce((options) =>
            engine.listen({ ...options, transcribe: true }),
          );
          await act(async () => {
            button("Hold to talk").dispatchEvent(
              new MouseEvent("click", { bubbles: true, detail: 0 }),
            );
            composerListening = vi.mocked(dictation.listen).mock.results.at(-1)!.value;
            if (ownership === "recording") await composerListening;
          });
          expect(engine.recording).toBe(ownership === "recording");
        }
        await act(async () =>
          engine.listen({
            mode: "endpoint",
            callId: "fixture-call",
            transcribe: true,
            onFinal: vi.fn(),
          }),
        );
        grant.resolve();
        await act(async () => composerListening);
        expect(container?.querySelector('[data-testid="hold-to-talk-strip"]')).toBeNull();
        act(() => closeToTray?.());
        expect(dictation.stop).not.toHaveBeenCalled();
        expect(engine.recording).toBe(true);
        expect(tracks.at(-1)!.stop).not.toHaveBeenCalled();
        if (ownership !== "idle") expect(tracks[0]!.stop).toHaveBeenCalledOnce();
      } finally {
        grant.resolve();
        detach();
        engine.stop("cancel");
      }
    },
  );

  it("does not cancel for tab switching, minimizing or ordinary visibility changes", () => {
    pointer(button("Hold to talk"), "pointerdown");
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("blur"));
    });
    expect(dictation.stop).not.toHaveBeenCalled();
  });

  it.each([
    ["browser", undefined],
    ["partial desktop", { platform: "darwin" }],
    ["older desktop", { platform: "win32", window: {} }],
  ])("unsubscribes on unmount and records with a %s bridge", (_name, bridge) => {
    act(() => root?.unmount());
    expect(unsubscribe).toHaveBeenCalledOnce();
    delete window.rakazoDesktop;
    if (bridge) window.rakazoDesktop = bridge as never;
    root = createRoot(container!);
    act(() => root?.render(<Harness onText={onText} />));
    pointer(button("Hold to talk"), "pointerdown");
    expect(dictation.listen).toHaveBeenCalledOnce();
  });

  it("sends what was said when the hold is released", () => {
    const mic = button("Hold to talk");
    pointer(mic, "pointerdown");
    expect(dictation.listen).toHaveBeenCalledWith(expect.objectContaining({ mode: "hold" }));
    heard("buy milk tomorrow");
    expect(container?.textContent).toContain("buy milk tomorrow");

    act(() => vi.advanceTimersByTime(TAP_MS + 100));
    pointer(mic, "pointerup");

    expect(dictation.submitHold).toHaveBeenCalledOnce();
    expect(onText).toHaveBeenCalledWith("buy milk tomorrow");
    expect(container?.querySelector('[data-testid="hold-to-talk-strip"]')).toBeNull();
  });

  it("treats a quick tap as a tap: nothing is sent and the hint shows", () => {
    const mic = button("Hold to talk");
    pointer(mic, "pointerdown");
    pointer(mic, "pointerup");

    expect(dictation.submitHold).not.toHaveBeenCalled();
    expect(dictation.stop).toHaveBeenCalledWith("cancel");
    expect(onText).not.toHaveBeenCalled();
    expect(container?.textContent).toContain("Hold to talk, release to send");
  });

  it("locks when the hold slides up, then sends only on Send", () => {
    const mic = button("Hold to talk");
    pointer(mic, "pointerdown", 400);
    pointer(mic, "pointermove", 400 - LOCK_DISTANCE_PX - 1);
    heard("call the plumber");
    act(() => vi.advanceTimersByTime(TAP_MS + 100));
    pointer(mic, "pointerup", 400 - LOCK_DISTANCE_PX - 1);

    expect(dictation.submitHold).not.toHaveBeenCalled();
    expect(container?.textContent).toContain("call the plumber");

    act(() => button("Send recording").click());
    expect(onText).toHaveBeenCalledWith("call the plumber");
  });

  it("discards a locked recording", () => {
    const mic = button("Hold to talk");
    pointer(mic, "pointerdown", 400);
    pointer(mic, "pointermove", 400 - LOCK_DISTANCE_PX - 1);
    heard("never mind");

    act(() => button("Discard recording").click());

    expect(dictation.stop).toHaveBeenCalledWith("cancel");
    expect(onText).not.toHaveBeenCalled();
    expect(container?.querySelector('[data-testid="hold-to-talk-strip"]')).toBeNull();
  });

  it("starts locked from the keyboard, since a key cannot be held and slid", () => {
    act(() => {
      button("Hold to talk").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
    });

    expect(dictation.listen).toHaveBeenCalledOnce();
    expect(button("Send recording")).toBeTruthy();
  });

  it("keeps the solid red under the held pointer in both themes", () => {
    const mic = button("Hold to talk");
    pointer(mic, "pointerdown");
    const classes = mic.className.split(" ");

    // The pointer hovers the button for the whole hold, so the outline hover colours
    // (a grey fill in dark, dark text) must give way to the recording colours.
    expect(classes).toEqual(
      expect.arrayContaining([
        "bg-destructive-fill",
        "hover:bg-destructive-fill",
        "dark:hover:bg-destructive-fill",
        "text-destructive-foreground",
        "hover:text-destructive-foreground",
      ]),
    );
    expect(classes).not.toContain("dark:hover:bg-input/50");
    expect(classes).not.toContain("hover:text-foreground");
  });
});
