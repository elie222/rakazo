// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act, createElement, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoicePlaybackState } from "../../lib/voice/voice";
import { VoicePlayerBar } from "./voice-player-bar";

const { activeTags, playbackState, useKeepAwake } = vi.hoisted(() => ({
  activeTags: new Set<string>(),
  playbackState: {
    current: { status: "idle", canPause: false } as VoicePlaybackState,
    listeners: new Set<() => void>(),
    set(next: VoicePlaybackState) {
      this.current = next;
      for (const listener of [...this.listeners]) listener();
    },
  },
  useKeepAwake: vi.fn(),
}));

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({ t: (strings: TemplateStringsArray) => strings[0] ?? "" }),
}));
vi.mock("expo-keep-awake", () => ({ useKeepAwake }));
vi.mock("../../lib/appearance/appearance", () => ({
  mobileTokens: () => ({
    foreground: "#111",
    border: "#ddd",
    background: "#fff",
    glassStroke: "#eee",
    glassFill: "#f8f8f8",
  }),
}));
vi.mock("../../lib/native/native", () => ({
  useThemedStyles: (factory: () => Record<string, unknown>) => factory(),
}));
vi.mock("../../lib/native/native-controls", () => ({ iosAtLeast: () => true }));
vi.mock("../../lib/voice/voice", () => ({
  subscribeVoicePlayback: (listener: () => void) => {
    playbackState.listeners.add(listener);
    return () => playbackState.listeners.delete(listener);
  },
  getVoicePlaybackState: () => playbackState.current,
  pauseVoicePlayback: vi.fn(),
  resumeVoicePlayback: vi.fn(),
  stopVoicePlayback: vi.fn(),
}));
vi.mock("../native/glass-surface", () => ({
  GlassSurface: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
}));
vi.mock("../native/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("react-native", () => ({
  Pressable: (props: { children?: ReactNode; onPress?: () => void; accessibilityLabel?: string }) =>
    createElement(
      "button",
      { type: "button", onClick: props.onPress, "aria-label": props.accessibilityLabel },
      props.children,
    ),
  Text: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
  StyleSheet: { create: <T,>(styles: T) => styles },
}));

describe("VoicePlayerBar keep-awake", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    activeTags.clear();
    playbackState.current = { status: "idle", canPause: false };
    playbackState.listeners.clear();
    useKeepAwake.mockImplementation((tag: string) => {
      useEffect(() => {
        activeTags.add(tag);
        return () => {
          activeTags.delete(tag);
        };
      }, [tag]);
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("keeps the screen awake while actively reading aloud and releases on pause or idle", () => {
    act(() => root.render(<VoicePlayerBar />));
    expect(activeTags.has("rakazo-read-aloud")).toBe(false);

    act(() => playbackState.set({ status: "playing", botId: "bot-1", canPause: false }));
    expect(activeTags.has("rakazo-read-aloud")).toBe(true);

    act(() => playbackState.set({ status: "paused", botId: "bot-1", canPause: true }));
    expect(activeTags.has("rakazo-read-aloud")).toBe(false);

    act(() => playbackState.set({ status: "playing", botId: "bot-1", canPause: true }));
    expect(activeTags.has("rakazo-read-aloud")).toBe(true);

    act(() => playbackState.set({ status: "idle", canPause: false }));
    expect(activeTags.has("rakazo-read-aloud")).toBe(false);
  });
});
