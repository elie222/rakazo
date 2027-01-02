// @vitest-environment ctrl-dom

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

const watchers = new Set<(snapshot: DictationSnapshot) => void>();
let onFinal: ((text: string) => void) | null = null;
let transcript = "";

function emit(snapshot: DictationSnapshot) {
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

function Harness({ onText, hasDraft }: { hasDraft?: boolean; onText: (text: string) => void }) {
  const talk = useHoldToTalk({ draftKey: "bot:one", transcribe: false, hasDraft, onText });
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

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.clearAllMocks();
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
    Object.assign(dictation.state, { status: "listening" });
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function button(name: string) {
    const found = container?.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
    if (!found) throw new Error(`Missing button: ${name}`);
    return found;
  }

  function pointer(target: Element, type: string, clientY = 400, pointerId = 1) {
    act(() => {
      const event = new MouseEvent(type, { bubbles: true, button: 0, clientY });
      Object.defineProperty(event, "pointerId", { value: pointerId });
      target.dispatchEvent(event);
    });
  }

  function heard(text: string) {
    transcript = text;
    act(() => emit({ status: "listening", transcript: text }));
  }

  it("drops an unsent recording when the window goes to the tray, not words already sent", () => {
    let hidden = () => {};
    vi.stubGlobal("rakazoDesktop", {
      background: {
        onHidden: (listener: () => void) => {
          hidden = listener;
          return () => {};
        },
      },
    });
    act(() => root?.render(<Harness key="desktop" onText={onText} />));
    act(() => hidden());
    expect(dictation.stop).not.toHaveBeenCalled();

    pointer(button("Hold to talk"), "pointerdown");
    Object.assign(dictation.state, { status: "transcribing" });
    act(() => hidden());
    expect(dictation.stop).not.toHaveBeenCalled();
    Object.assign(dictation.state, { status: "listening" });
    act(() => hidden());
    expect(dictation.stop).toHaveBeenCalledWith("cancel");
    expect(container?.querySelector("[data-testid=hold-to-talk-strip]")).toBeNull();
  });

  it("does not start recording when the speech model finishes downloading in the tray", () => {
    let ready = () => {};
    function Setup() {
      ready = useHoldToTalk({ draftKey: "bot:one", onText }).onTinyAsrReady;
      return null;
    }
    act(() => root?.render(<Setup />));
    vi.stubGlobal("rakazoDesktop", { background: {} });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => ready());
    visibility.mockRestore();
    expect(dictation.listen).not.toHaveBeenCalled();
    act(() => ready());
    expect(dictation.listen).toHaveBeenCalledOnce();
  });

  it.each(["pointerup", "pointercancel", "pointermove"])(
    "ignores %s from a second finger during a hold",
    (type) => {
      const mic = button("Hold to talk");
      pointer(mic, "pointerdown");
      heard("first recording");
      act(() => vi.advanceTimersByTime(TAP_MS));
      pointer(mic, "pointerdown", 400, 2);
      pointer(mic, type, 400 - LOCK_DISTANCE_PX, 2);
      expect(onText).not.toHaveBeenCalled();
      pointer(mic, "pointerup");
      expect(onText).toHaveBeenCalledExactlyOnceWith("first recording", false);
    },
  );

  it("sends what was said when the hold is released", () => {
    const mic = button("Hold to talk");
    pointer(mic, "pointerdown");
    expect(dictation.listen).toHaveBeenCalledWith(expect.objectContaining({ mode: "hold" }));
    heard("buy milk tomorrow");
    expect(container?.textContent).toContain("buy milk tomorrow");

    act(() => vi.advanceTimersByTime(TAP_MS + 100));
    pointer(mic, "pointerup");

    expect(dictation.submitHold).toHaveBeenCalledOnce();
    expect(onText).toHaveBeenCalledWith("buy milk tomorrow", false);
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
    expect(onText).toHaveBeenCalledWith("call the plumber", false);
  });

  it("still offers draft review after the initial attachment is removed", () => {
    act(() => root?.render(<Harness onText={onText} hasDraft />));
    const mic = button("Hold to talk");
    pointer(mic, "pointerdown");
    pointer(mic, "pointermove", 400 - LOCK_DISTANCE_PX - 1);
    heard("review this");
    act(() => root?.render(<Harness onText={onText} />));
    act(() => button("Add to draft").click());
    expect(onText).toHaveBeenCalledWith("review this", true);
  });

  it("keeps Add to draft after an attachment is removed during transcription", () => {
    const mic = button("Hold to talk");
    pointer(mic, "pointerdown");
    pointer(mic, "pointermove", 400 - LOCK_DISTANCE_PX - 1);
    act(() => root?.render(<Harness onText={onText} hasDraft />));
    vi.mocked(dictation.submitHold).mockImplementationOnce(() =>
      emit({ status: "transcribing", transcript: "" }),
    );
    act(() => button("Add to draft").click());
    act(() => root?.render(<Harness onText={onText} />));
    act(() => onFinal?.("review this"));
    expect(onText).toHaveBeenCalledWith("review this", true);
  });

  it("puts interrupted words in an empty draft even after the user releases the mic", () => {
    const mic = button("Hold to talk");
    pointer(mic, "pointerdown");
    act(() =>
      emit({
        status: "idle",
        transcript: "unfinished words",
        permissionDenied: true,
        error: "Denied",
      }),
    );
    pointer(mic, "pointerup");
    expect(onText).toHaveBeenCalledExactlyOnceWith("unfinished words", true);
    expect(dictation.submitHold).not.toHaveBeenCalled();
  });

  it("does not cancel a replacement session when the old pointer is cancelled", () => {
    const mic = button("Hold to talk");
    pointer(mic, "pointerdown");
    act(() => emit({ status: "idle", transcript: "" }));
    act(() => emit({ status: "listening", transcript: "another session" }));
    pointer(mic, "pointercancel");
    expect(dictation.stop).not.toHaveBeenCalled();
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
