// @vitest-environment jsdom

import { deferred, flush } from "@rakazo/core/test-async";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { dictation } from "../../../lib/calls/dictation";
import { invalidateVoiceConsent } from "../../../lib/calls/voice-consent";
import { useHoldToTalk } from "./hold-to-talk";

let talk: ReturnType<typeof useHoldToTalk>;
const onText = vi.fn();
function Harness() {
  talk = useHoldToTalk({ transcribe: true, onText });
  return null;
}

afterEach(() => {
  dictation.stop("cancel");
  invalidateVoiceConsent();
  delete window.rakazoDesktop;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  onText.mockClear();
});

it.each(["unsubmitted", "submitted-flushing", "submitted-transcribing"])(
  "handles tray close with real dictation: %s",
  async (phase) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let closeToTray: (() => void) | undefined;
    window.rakazoDesktop = {
      window: {
        onCloseToTray: (listener: () => void) => {
          closeToTray = listener;
          return () => {
            closeToTray = undefined;
          };
        },
      },
    } as never;
    const track = { stop: vi.fn() };
    vi.stubGlobal("navigator", {
      language: "en-US",
      mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) },
    });
    let recorder: Recorder;
    class Recorder {
      state = "inactive";
      ondataavailable: ((event: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      constructor() {
        recorder = this;
      }
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
      }
      flush() {
        this.state = "inactive";
        this.ondataavailable?.({ data: new Blob(["fixture audio"], { type: "audio/webm" }) });
        this.onstop?.();
      }
    }
    vi.stubGlobal("MediaRecorder", Recorder);
    const response = deferred<Response>();
    const requested = deferred<AbortSignal>();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith("/rpc/aiConsent/status")) {
          return Response.json({ json: { scope: "account-space", version: 1, recipients: [] } });
        }
        expect(url).toBe("/api/voice/transcribe");
        requested.resolve(init!.signal!);
        // Deliberately ignore abort to exercise the engine's late-result guard too.
        return response.promise;
      }),
    );
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(<Harness />));
      await act(async () => {
        talk.startHandsFree();
        await flush();
      });
      expect(dictation.recording).toBe(true);
      if (phase !== "unsubmitted") act(() => talk.submit());
      if (phase === "submitted-flushing") {
        expect(dictation.state.status).toBe("listening");
        act(() => closeToTray?.());
      }
      await act(async () => {
        recorder!.flush();
        await flush();
      });
      const signal = await requested.promise;
      expect(dictation.state.status).toBe("transcribing");
      if (phase !== "submitted-flushing") act(() => closeToTray?.());
      expect(signal.aborted).toBe(phase === "unsubmitted");
      await act(async () => {
        response.resolve(Response.json({ text: "fixture transcript" }));
        await flush();
      });
      expect(track.stop).toHaveBeenCalledOnce();
      if (phase === "unsubmitted") {
        expect(talk.recording).toBeNull();
        expect(onText).not.toHaveBeenCalled();
      } else expect(onText).toHaveBeenCalledExactlyOnceWith("fixture transcript");
    } finally {
      response.resolve(Response.json({ text: "late fixture" }));
      await act(async () => {
        root.unmount();
        dictation.stop("cancel");
        await flush();
      });
    }
  },
);
