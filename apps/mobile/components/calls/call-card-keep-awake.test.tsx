// @vitest-environment jsdom

import { CALL_ENDED_HOLD_MS } from "@rakazo/core";
import type { ReactNode } from "react";
import { act, createElement, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rpc } from "../../lib/api/api";
import type { CallDeps } from "../../lib/calls/call-deps";
import {
  endCall,
  getEndedNotice,
  startCall,
  toggleTranscript,
  useCallActive,
} from "../../lib/calls/call-session";
import { saveSpeechRate } from "../../lib/calls/speech-rate-preference";
import { hapticImpact } from "../../lib/native/haptics";
import { CallCard } from "./CallCard";
import { VoicePlayerBar } from "./voice-player-bar";

vi.mock("../../lib/native/haptics", () => ({
  hapticImpact: vi.fn(),
  hapticSelection: vi.fn(),
  hapticSuccess: vi.fn(),
}));

const { activeTags, platform, sessionChange, startBackground, stopBackground, useKeepAwake } =
  vi.hoisted(() => ({
    activeTags: new Set<string>(),
    platform: { OS: "android", Version: 35 },
    sessionChange: {
      generation: 0,
      listeners: new Set<() => void>(),
      /** Emulates a sign-in or sign-out: a new generation notifies every observer. */
      fire() {
        this.generation += 1;
        for (const listener of this.listeners) listener();
      },
    },
    startBackground: vi.fn(async () => false),
    stopBackground: vi.fn(async () => undefined),
    useKeepAwake: vi.fn(),
  }));

vi.mock("../../lib/calls/call-background", () => ({
  startCallBackground: startBackground,
  stopCallBackground: stopBackground,
}));
vi.mock("expo-audio", () => ({
  AudioModule: { getRecordingPermissionsAsync: async () => ({ granted: true }) },
}));
vi.mock("expo-keep-awake", () => ({ useKeepAwake }));
vi.mock("react-native-reanimated", () => ({ useReducedMotion: () => true }));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock("react-native", () => {
  function View({ children }: { children?: ReactNode }) {
    return createElement("div", null, children);
  }
  return {
    View,
    Text: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
    Pressable: (props: {
      children?: ReactNode;
      onPress?: () => void;
      accessibilityLabel?: string;
    }) =>
      createElement(
        "button",
        { type: "button", onClick: props.onPress, "aria-label": props.accessibilityLabel },
        props.children,
      ),
    Animated: {
      View,
      Value: class {
        setValue = vi.fn();
      },
      loop: () => ({ start: vi.fn(), stop: vi.fn() }),
      sequence: vi.fn(),
      timing: vi.fn(),
      delay: vi.fn(),
    },
    Platform: platform,
    StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  };
});
vi.mock("../native/glass-icon-button", () => ({
  GlassIconButton: ({
    accessibilityLabel,
    onPress,
  }: {
    accessibilityLabel: string;
    onPress: () => void;
  }) =>
    createElement("button", { type: "button", "aria-label": accessibilityLabel, onClick: onPress }),
}));
vi.mock("../../lib/api/api", () => ({
  rpc: vi.fn().mockResolvedValue({ name: "Test" }),
  applyMobileThreadEvent: vi.fn(),
  currentApiBase: () => "http://api.test",
  selectedSpaceId: () => "space-1",
  captureApiRequestContext: vi.fn(async () => ({
    apiBase: "http://api.test",
    sessionGeneration: sessionChange.generation,
    headers: {},
  })),
}));
vi.mock("../../lib/api/mobile-types", () => ({
  blockText: vi.fn(),
}));
vi.mock("../../lib/api/api-server", () => ({
  configureSessionEndHangUp: vi.fn(),
}));
vi.mock("../../lib/api/api-live", () => ({
  subscribeThread: vi.fn(),
}));
vi.mock("../../lib/api/session", () => ({
  currentSessionGeneration: () => sessionChange.generation,
  subscribeSessionGeneration: (listener: () => void) => {
    sessionChange.listeners.add(listener);
    return () => sessionChange.listeners.delete(listener);
  },
}));
vi.mock("../../lib/native/native", () => ({
  useMobileTokens: () => ({ foreground: "#000000" }),
  useThemedStyles: (create: () => unknown) => create(),
}));
vi.mock("../../lib/appearance/appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("../bots/bot-avatar", () => ({ BotAvatar: () => null }));
vi.mock("../native/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("expo-file-system", () => ({ File: class {} }));
const idlePlayback = vi.hoisted((): { status: string; callId?: string } => ({ status: "idle" }));
vi.mock("../../lib/voice/voice", () => ({
  subscribeVoicePlayback: () => () => undefined,
  getVoicePlaybackState: () => idlePlayback,
  pauseVoicePlayback: vi.fn(),
  resumeVoicePlayback: vi.fn(),
  stopVoicePlayback: vi.fn(),
  createSpeechOwner: () => Symbol("SpeechOwner"),
  speakText: vi.fn(),
  stopSpeaking: vi.fn(),
  setCallAudio: vi.fn(async () => undefined),
  setDictationAudio: vi.fn(async () => undefined),
}));
vi.mock("../../lib/voice/dictation", () => ({ available: vi.fn(), listen: vi.fn() }));
vi.mock("../../lib/calls/call-sounds", () => ({
  playCallCue: vi.fn(),
  preloadWaitSound: vi.fn(),
  releaseWaitSound: vi.fn(),
  startWaitSound: vi.fn(),
  stopWaitSound: vi.fn(),
}));

const deps: CallDeps = {
  dictate: async () => true,
  record: vi.fn(),
  transcribe: vi.fn(),
  send: vi.fn(),
  answer: vi.fn(),
  followUp: vi.fn(),
  endCall: async () => undefined,
  speak: async () => undefined,
  watch: () => vi.fn(),
  stopSpeaking: vi.fn(),
  audio: async () => undefined,
  cue: async () => undefined,
  waitSound: vi.fn(),
  showError: vi.fn(),
};

describe("CallCard background lifetime", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    useKeepAwake.mockImplementation((tag: string) => {
      useEffect(() => {
        activeTags.add(tag);
        return () => {
          activeTags.delete(tag);
        };
      }, [tag]);
    });
    activeTags.clear();
    platform.OS = "android";
    sessionChange.generation = 0;
    startBackground.mockReset();
    startBackground.mockResolvedValue(false);
    stopBackground.mockReset();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    act(() => {
      endCall();
      root.unmount();
    });
    if (getEndedNotice()) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, CALL_ENDED_HOLD_MS + 20));
      });
    }
    container.remove();
    activeTags.clear();
    vi.unstubAllGlobals();
  });

  it("only rerenders call-presence subscribers when a call starts or ends", async () => {
    const render = vi.fn();
    function CallPresence() {
      const active = useCallActive();
      render(active);
      return null;
    }
    act(() => root.render(<CallPresence />));
    expect(render).toHaveBeenLastCalledWith(false);
    await act(async () => {
      startCall({ botId: "bot-1", botName: "Ada" }, deps);
    });
    expect(render).toHaveBeenLastCalledWith(true);
    render.mockClear();
    act(() => toggleTranscript());
    expect(render).not.toHaveBeenCalled();
    act(() => endCall());
    expect(render).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("keeps call and read-aloud speed buttons in sync", async () => {
    idlePlayback.status = "playing";
    try {
      await act(async () => {
        startCall({ botId: "bot-1", botName: "Ada" }, deps);
        root.render(
          <>
            <CallCard />
            <VoicePlayerBar />
          </>,
        );
      });
      const speeds = (rate: string) =>
        container.querySelectorAll<HTMLButtonElement>(`[aria-label="Playback speed: ${rate}×"]`);
      expect(speeds("1")).toHaveLength(2);
      await act(async () => speeds("1")[0]!.click());
      expect(speeds("1.25")).toHaveLength(2);
      await act(async () => speeds("1.25")[1]!.click());
      expect(speeds("1.5")).toHaveLength(2);
    } finally {
      idlePlayback.status = "idle";
      await act(async () => {
        await saveSpeechRate(1);
      });
    }
  });

  it("hides VoicePlayerBar while a voice call owns playback", async () => {
    idlePlayback.status = "playing";
    idlePlayback.callId = "call-1";
    try {
      await act(async () => {
        startCall({ botId: "bot-1", botName: "Ada" }, deps);
        root.render(
          <>
            <CallCard />
            <VoicePlayerBar />
          </>,
        );
      });
      // Only CallCard's speed button renders; the duplicate VoicePlayerBar is hidden.
      expect(
        container.querySelectorAll<HTMLButtonElement>('[aria-label="Playback speed: 1×"]'),
      ).toHaveLength(1);
      expect(container.querySelector('[aria-label="Stop"]')).toBeNull();
    } finally {
      idlePlayback.status = "idle";
      delete idlePlayback.callId;
    }
  });

  it("uses explicit hang-up feedback only when the Hang up button is pressed", async () => {
    act(() => root.render(<CallCard />));
    await act(async () => {
      startCall({ botId: "bot-1", botName: "Ada" }, deps);
    });
    vi.mocked(hapticImpact).mockClear();
    const button = container.querySelector<HTMLButtonElement>('[aria-label="Hang up"]');
    expect(button).not.toBeNull();
    await act(async () => button?.click());
    expect(hapticImpact).toHaveBeenCalledOnce();
    expect(container.querySelector('[aria-label="Hang up"]')).toBeNull();
    expect(container.textContent).toContain("Call ended");
    await act(async () => endCall());
    expect(hapticImpact).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("Call ended");
  });

  it("keeps the screen awake while the native service has not started", async () => {
    act(() => root.render(<CallCard />));
    expect(activeTags.size).toBe(0);

    await act(async () => {
      startCall({ botId: "bot-1", botName: "Ada" }, deps);
      await Promise.resolve();
    });

    expect(startBackground).toHaveBeenCalledWith("Ada");
    expect(activeTags.has("rakazo-call")).toBe(true);
  });

  it("releases the screen awake hold once the native service starts", async () => {
    startBackground.mockResolvedValue(true);
    act(() => root.render(<CallCard />));

    await act(async () => {
      startCall({ botId: "bot-1", botName: "Ada" }, deps);
      await Promise.resolve();
    });

    expect(startBackground).toHaveBeenCalledWith("Ada");
    expect(activeTags.has("rakazo-call")).toBe(false);

    await act(async () => endCall());
    expect(stopBackground).toHaveBeenCalled();
  });

  it("keeps the screen awake on iOS without the Android call service", async () => {
    platform.OS = "ios";
    act(() => root.render(<CallCard />));

    await act(async () => {
      startCall({ botId: "bot-1", botName: "Ada" }, deps);
      await Promise.resolve();
    });

    expect(startBackground).not.toHaveBeenCalled();
    expect(activeTags.has("rakazo-call")).toBe(true);
  });

  it("shows the signed-in account's initial after a session change", async () => {
    const me = vi.mocked(rpc);
    me.mockResolvedValueOnce({ name: "Alicja" } as never);
    me.mockClear();
    // The card stays mounted in the app layout; earlier tests left another session's initial.
    act(() => root.render(<CallCard />));
    act(() => sessionChange.fire());

    await act(async () => {
      startCall({ botId: "bot-1", botName: "Rex" }, deps);
    });
    await vi.waitFor(() => expect(container.textContent).toContain("A"));
    expect(me).toHaveBeenCalledWith("me", undefined, expect.anything());
    expect(me).toHaveBeenCalledTimes(1);

    await act(async () => endCall());
    // A different account signs in without an app restart; the card stays mounted.
    me.mockResolvedValueOnce({ name: "Bartek" } as never);
    act(() => sessionChange.fire());

    await act(async () => {
      startCall({ botId: "bot-2", botName: "Nova" }, deps);
    });
    await vi.waitFor(() => expect(container.textContent).toContain("B"));
    expect(me).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain("A");
  });
});
