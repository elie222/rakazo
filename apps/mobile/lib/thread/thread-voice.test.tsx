// @vitest-environment ctrl-dom

import * as SecureStore from "expo-secure-store";
import { act, createElement, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { Alert } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rpc } from "../api/api";
import type { MobileBot, MobileMessage, MobileSnapshot } from "../api/mobile-types";
import { blockText } from "../api/mobile-types";
import { clearSessionToken, currentSessionGeneration, saveSessionToken } from "../api/session";
import { saveCallAutoLanguage } from "../calls/call-language-preference";
import {
  getSnapshot as getCallSnapshot,
  setCallProviderTranscribe,
  startCall,
} from "../calls/call-session";
import { loadCallGreetingEnabled } from "../calls/call-sounds";
import type { CallState } from "../calls/call-state";
import { takeShortcutVoiceChat } from "../calls/voice-chat-intent";
import {
  DEVICE_VOICE_KEY,
  needsDeviceVoiceConfirmation,
  saveDeviceVoiceEnabled,
} from "../voice/device-voice";
import { speakQueue, speakText } from "../voice/voice";
import { useAutoSpeakReply, useSpeakMessages, useThreadVoiceCall } from "./thread-voice";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
vi.mock("expo-router", () => ({
  useNavigation: () => ({ isFocused: () => true }),
  useFocusEffect: (callback: () => () => void) => useEffect(callback, [callback]),
  useRouter: () => router,
}));
vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  AppState: { currentState: "active", addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
}));
vi.mock("../notifications/live-notifications", () => ({
  stopLiveNotifications: vi.fn(async () => undefined),
}));
vi.mock("./send/thread-feedback", () => ({ clearFailedSends: vi.fn() }));
vi.mock("../api/network-cache", () => ({ clearNetworkCache: vi.fn() }));
// Signed out, every request fails; device voice needs none of them to start the microphone.
vi.mock("../api/mobile-types", () => ({
  blockText: vi.fn(),
}));
vi.mock("../api/api", () => ({
  captureApiRequestContext: vi.fn(async () => ({
    apiBase: "https://api.example.test",
    headers: { "x-rakazo-space-id": "space-riley" },
    sessionGeneration: currentSessionGeneration(),
  })),
  rpc: vi.fn(async () => {
    throw new Error("Unauthorized");
  }),
  selectedSpaceId: () => "space-riley",
}));
vi.mock("../calls/call-session", () => ({
  getSnapshot: vi.fn((): null => null),
  setCallProviderTranscribe: vi.fn(),
  startCall: vi.fn(() => "call-1"),
}));
vi.mock("../calls/call-sounds", () => ({ loadCallGreetingEnabled: vi.fn(async () => true) }));
vi.mock("../voice/dictation", () => ({ available: async () => true }));
vi.mock("../voice/voice", () => ({
  speakQueue: vi.fn(async () => true),
  speakText: vi.fn(async () => true),
}));
vi.mock("../calls/voice-chat-intent", () => ({
  onShortcutVoiceChat: () => () => undefined,
  takeShortcutVoiceChat: vi.fn(() => false),
}));

const riley = { id: "riley", name: "Riley" } as MobileBot;
const max = { id: "max", name: "Max" } as MobileBot;
const bots = [riley, max];

describe("useThreadVoiceCall hand-over", () => {
  let root: Root;
  let openBotChat: ((target: MobileBot, ring: boolean) => void) | undefined;
  let startVoiceCall: (() => Promise<void>) | undefined;
  const activeBotIdRef = { current: "" as string | undefined };

  function render(botId: string, shownThreadId?: string) {
    activeBotIdRef.current = botId;
    function Thread() {
      const voiceCall = useThreadVoiceCall({
        botId,
        readOnly: false,
        displayName: bots.find((bot) => bot.id === botId)?.name,
        mentionBots: bots,
        mentionBotsRef: { current: bots },
        shownThreadIdRef: { current: shownThreadId },
        activeBotId: activeBotIdRef,
      });
      openBotChat = voiceCall.openBotChat;
      startVoiceCall = voiceCall.startVoiceCall;
      return null;
    }
    act(() => root.render(createElement(Thread, { key: botId })));
  }

  async function flush() {
    await act(async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
  }

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.mocked(startCall).mockClear();
    vi.mocked(setCallProviderTranscribe).mockClear();
    router.push.mockClear();
    vi.mocked(Alert.alert).mockClear();
    vi.mocked(takeShortcutVoiceChat).mockReset().mockReturnValue(false);
    vi.mocked(loadCallGreetingEnabled).mockReset().mockResolvedValue(true);
    await saveSessionToken("fake-token-a");
    await saveDeviceVoiceEnabled(true);
    root = createRoot(document.createElement("div"));
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  it("rings the bot the caller was put through to in the same session", async () => {
    render("riley");
    const session = currentSessionGeneration();
    openBotChat?.(max, true);
    render("max");
    await flush();

    expect(startCall).toHaveBeenCalledOnce();
    expect(startCall).toHaveBeenCalledWith(expect.objectContaining({ botId: "max", session }));
  });

  async function legacyChoice(device = true) {
    await SecureStore.setItemAsync("rakazo.device-voice", "1");
    await SecureStore.setItemAsync(DEVICE_VOICE_KEY, device ? "1" : "0");
  }

  it.each(["Cancel", "Cloud default", "This device", "changed default"])(
    "waits for a legacy device choice before starting a call: %s",
    async (choice) => {
      await legacyChoice();
      let included = "active";
      vi.mocked(rpc).mockImplementation((async (proc: string) => {
        if (proc === "voice/status")
          return { ready: true, transcribe: true, realtime: true, included };
        throw new Error("Unauthorized");
      }) as typeof rpc);
      render("riley");
      const call = startVoiceCall?.();
      await flush();
      expect(startCall).not.toHaveBeenCalled();
      expect(await needsDeviceVoiceConfirmation()).toBe(true);
      if (choice === "changed default") included = "available";
      const answer = choice === "changed default" ? "Cloud default" : choice;
      vi.mocked(Alert.alert)
        .mock.calls[0]?.[2]?.find((button) => button.text === answer)
        ?.onPress?.();
      await call;
      vi.mocked(rpc).mockReset().mockRejectedValue(new Error("Unauthorized"));
      if (choice === "Cancel" || choice === "changed default") {
        expect(await needsDeviceVoiceConfirmation()).toBe(true);
        expect(startCall).not.toHaveBeenCalled();
        return;
      }
      const local = choice === "This device";
      expect(await needsDeviceVoiceConfirmation()).toBe(false);
      expect(await SecureStore.getItemAsync(DEVICE_VOICE_KEY)).toBe(local ? "1" : "cloud");
      expect(startCall).toHaveBeenCalledWith(
        expect.objectContaining({ realtime: !local, deviceOnly: local }),
      );
    },
  );

  it.each([true, false])(
    "does not bypass confirmation when status recovers (device: %s)",
    async (device) => {
      await legacyChoice(device);
      let reads = 0;
      vi.mocked(rpc).mockImplementation((async (proc: string) => {
        if (proc !== "voice/status") throw new Error("Unauthorized");
        if (++reads === 1) throw new Error("Offline");
        return { ready: true, transcribe: true, realtime: true, included: "active" };
      }) as typeof rpc);
      render("riley");
      await startVoiceCall?.();
      await flush();
      vi.mocked(rpc).mockReset().mockRejectedValue(new Error("Unauthorized"));
      expect(reads).toBe(device ? 2 : 1);
      if (device) {
        expect(setCallProviderTranscribe).toHaveBeenCalledWith(true, "call-1");
        expect(startCall).toHaveBeenCalledWith(
          expect.objectContaining({ realtime: false, transcribe: false }),
        );
      } else expect(startCall).not.toHaveBeenCalled();
    },
  );

  it("keeps playback local and checks the transcription fallback when storage is locked", async () => {
    await saveDeviceVoiceEnabled(false);
    vi.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error("Locked"));
    vi.mocked(rpc).mockImplementation((async (proc: string) => {
      if (proc !== "voice/status") throw new Error("Unauthorized");
      return { ready: true, transcribe: true, realtime: true };
    }) as typeof rpc);
    render("riley");
    await startVoiceCall?.();
    await flush();
    expect(startCall).toHaveBeenCalledWith(
      expect.objectContaining({ deviceOnly: true, realtime: false, transcribe: false }),
    );
    expect(await SecureStore.getItemAsync(DEVICE_VOICE_KEY)).toBe("cloud");
    vi.mocked(rpc).mockReset().mockRejectedValue(new Error("Unauthorized"));
    expect(setCallProviderTranscribe).toHaveBeenCalledExactlyOnceWith(true, "call-1");
  });

  it("keeps automatic transcription available with local replies when storage is locked", async () => {
    await saveDeviceVoiceEnabled(false);
    vi.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error("Locked"));
    vi.mocked(rpc).mockImplementation((async (proc: string) => {
      if (proc !== "voice/status") throw new Error("Unauthorized");
      return { ready: true, transcribe: true, realtime: true, included: "active" };
    }) as typeof rpc);
    await saveCallAutoLanguage(true);
    try {
      render("riley");
      await startVoiceCall?.();
      await flush();
      expect(startCall).toHaveBeenCalledWith(
        expect.objectContaining({ deviceOnly: true, realtime: false, transcribe: true }),
      );
    } finally {
      await saveCallAutoLanguage(false);
      vi.mocked(rpc).mockReset().mockRejectedValue(new Error("Unauthorized"));
    }
  });

  it.each(["reopening the chat", "answering a call"])(
    "ignores a chooser answer after %s",
    async (event) => {
      await legacyChoice();
      vi.mocked(rpc).mockImplementationOnce((async () => ({
        ready: true,
        transcribe: true,
        realtime: true,
        included: "active",
      })) as typeof rpc);
      render("riley");
      const call = startVoiceCall?.();
      await flush();
      const choice = vi.mocked(Alert.alert).mock.calls[0]?.[2]?.[0];
      expect(choice).toBeDefined();
      if (event === "answering a call") {
        vi.mocked(getCallSnapshot).mockReturnValueOnce({
          botId: "max",
          phase: "speaking",
        } as CallState);
      } else {
        render("max");
        render("riley");
      }
      choice?.onPress?.();
      await call;
      expect(await needsDeviceVoiceConfirmation()).toBe(true);
      expect(startCall).not.toHaveBeenCalled();
    },
  );

  it("starts a shortcut call with a fresh greeting", async () => {
    vi.mocked(takeShortcutVoiceChat).mockReturnValueOnce(true);
    render("riley");
    await flush();
    expect(startCall).toHaveBeenCalledOnce();
    expect(startCall).toHaveBeenCalledWith(
      expect.objectContaining({ botId: "riley", greeting: "Hello, Riley here." }),
    );
  });
  it("starts an outgoing call pinned to the Space it starts in", async () => {
    render("riley");
    await act(async () => {
      await startVoiceCall?.();
    });
    expect(startCall).toHaveBeenCalledOnce();
    // Switching organization or Space mid-call must not move the call's turns or hang-up
    // to another Space, so the call starts with the Space captured here.
    expect(startCall).toHaveBeenCalledWith(
      expect.objectContaining({
        requestContext: expect.objectContaining({
          headers: expect.objectContaining({ "x-rakazo-space-id": "space-riley" }),
        }),
      }),
    );
  });

  it("pins a call to the chat on screen before the bot list catches up with a switch", async () => {
    const listed = [{ ...riley, threadId: "shared-chat" }, max];
    bots.splice(0, bots.length, ...listed);
    try {
      render("riley", "private-chat");
      await act(async () => {
        await startVoiceCall?.();
      });
      render("riley");
      await act(async () => {
        await startVoiceCall?.();
      });
    } finally {
      bots.splice(0, bots.length, riley, max);
    }
    expect(vi.mocked(startCall).mock.calls.map(([call]) => call.threadId)).toEqual([
      "private-chat",
      "shared-chat",
    ]);
  });

  it("shows why a call could not start instead of opening Voice settings", async () => {
    await saveDeviceVoiceEnabled(false);
    render("riley");
    await act(async () => {
      await startVoiceCall?.();
    });
    expect(startCall).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
    expect(Alert.alert).toHaveBeenCalledWith("Could not start the call", "Unauthorized");
  });

  it("offers both device language and Space provider settings for missing transcription", async () => {
    await saveCallAutoLanguage(true);
    vi.mocked(rpc).mockImplementation((async (proc: string) => {
      if (proc === "voice/status") return { ready: true, transcribe: false };
      if (proc === "spaceSettings/overrides") return ["voice"];
      throw new Error("Unauthorized");
    }) as typeof rpc);
    render("riley");
    await act(async () => {
      await startVoiceCall?.();
    });
    await saveCallAutoLanguage(false);
    vi.mocked(rpc).mockReset().mockRejectedValue(new Error("Unauthorized"));
    expect(router.push).not.toHaveBeenCalled();
    const buttons = vi.mocked(Alert.alert).mock.calls[0]?.[2];
    const openVoice = buttons?.find((button) => button.text === "Open Voice");
    openVoice?.onPress?.();
    expect(router.push).toHaveBeenCalledWith({
      pathname: "/voice",
      params: { spaceId: "space-riley" },
    });
    const device = buttons?.find((button) => button.text === "This device");
    device?.onPress?.();
    expect(router.push).toHaveBeenLastCalledWith("/voice");
    render("max");
    device?.onPress?.();
    expect(router.push).toHaveBeenCalledTimes(2);
  });

  it("guides to the Space's own Voice settings when the Space overrides voice", async () => {
    await saveDeviceVoiceEnabled(false);
    vi.mocked(rpc).mockImplementation((async (proc: string) => {
      if (proc === "voice/status") return { ready: false, transcribe: false };
      if (proc === "spaceSettings/overrides") return ["voice"];
      throw new Error("Unauthorized");
    }) as typeof rpc);
    render("riley");
    await act(async () => {
      await startVoiceCall?.();
    });
    vi.mocked(rpc).mockReset().mockRejectedValue(new Error("Unauthorized"));
    expect(router.push).not.toHaveBeenCalled();
    expect(Alert.alert).toHaveBeenCalledWith(
      "Connect a voice provider",
      "Voice calls work best with a connected voice provider in Voice settings.",
      expect.arrayContaining([expect.objectContaining({ text: "Open Voice" })]),
    );
    const buttons = vi.mocked(Alert.alert).mock.calls[0]?.[2];
    const openVoice = buttons?.find((button) => button.text === "Open Voice");
    openVoice?.onPress?.();
    expect(router.push).toHaveBeenCalledWith({
      pathname: "/voice",
      params: { spaceId: "space-riley" },
    });
  });

  it("ignores the transcription alert after leaving the chat", async () => {
    await saveCallAutoLanguage(true);
    try {
      vi.mocked(rpc).mockImplementation((async (proc: string) => {
        if (proc === "voice/status") return { ready: true, transcribe: false };
        throw new Error("Unavailable");
      }) as typeof rpc);
      render("riley");
      await startVoiceCall?.();
      const buttons = vi.mocked(Alert.alert).mock.calls[0]?.[2];
      const openVoice = buttons?.find((button) => button.text === "Open Voice");
      expect(openVoice?.onPress).toBeDefined();
      render("max");
      openVoice?.onPress?.();
      expect(router.push).not.toHaveBeenCalled();
    } finally {
      await saveCallAutoLanguage(false);
      vi.mocked(rpc).mockReset().mockRejectedValue(new Error("Unauthorized"));
    }
  });

  it("ignores tapping Open Voice after navigating to another chat", async () => {
    await saveDeviceVoiceEnabled(false);
    vi.mocked(rpc).mockImplementation((async (proc: string) => {
      if (proc === "voice/status") return { ready: false, transcribe: false };
      if (proc === "spaceSettings/overrides") return ["voice"];
      throw new Error("Unauthorized");
    }) as typeof rpc);
    render("riley");
    await act(async () => {
      await startVoiceCall?.();
    });
    vi.mocked(rpc).mockReset().mockRejectedValue(new Error("Unauthorized"));
    render("max");
    const buttons = vi.mocked(Alert.alert).mock.calls[0]?.[2];
    const openVoice = buttons?.find((button) => button.text === "Open Voice");
    openVoice?.onPress?.();
    expect(router.push).not.toHaveBeenCalled();
  });

  it("starts fresh and put-through calls straight to listening with the greeting off", async () => {
    vi.mocked(loadCallGreetingEnabled).mockResolvedValue(false);
    vi.mocked(takeShortcutVoiceChat).mockReturnValueOnce(true);
    render("riley");
    await flush();
    openBotChat?.(max, true);
    render("max");
    await flush();

    expect(vi.mocked(startCall).mock.calls.map(([call]) => [call.botId, call.greeting])).toEqual([
      ["riley", undefined],
      ["max", undefined],
    ]);
  });

  it("keeps the greeting when the setting cannot be read", async () => {
    vi.mocked(loadCallGreetingEnabled).mockRejectedValue(new Error("device locked"));
    vi.mocked(takeShortcutVoiceChat).mockReturnValueOnce(true);
    render("riley");
    await flush();
    expect(startCall).toHaveBeenCalledWith(
      expect.objectContaining({ botId: "riley", greeting: "Hello, Riley here." }),
    );
  });

  it("drops a hand-over queued before a sign-out", async () => {
    render("riley");
    openBotChat?.(max, true);
    await clearSessionToken();
    render("max");
    await flush();

    expect(startCall).not.toHaveBeenCalled();
  });
});

describe("read-aloud while a call is active", () => {
  let root: Root;
  let latestSpeakFrom: ReturnType<typeof useSpeakMessages>;

  const speakingBot = { id: "bot-b", name: "Bee", autoSpeak: true } as unknown as MobileBot;

  function activeCall(): CallState {
    return { botId: "bot-a", phase: "speaking" } as unknown as CallState;
  }

  function message(id: string, text: string): MobileMessage {
    return { id, role: "bot", blocks: [{ kind: "text", text }] } as unknown as MobileMessage;
  }

  function snapshot(messages: MobileMessage[], runStatus?: string): MobileSnapshot {
    return {
      botId: "bot-b",
      messages,
      run: runStatus ? { id: "run-1", status: runStatus } : null,
    } as unknown as MobileSnapshot;
  }

  function AutoSpeakHarness({ snap }: { snap: MobileSnapshot }) {
    useAutoSpeakReply({
      botId: speakingBot.id,
      inGroup: false,
      currentBot: speakingBot,
      snap,
      showingSaved: false,
    });
    return null;
  }

  function ManualReadHarness({ messages }: { messages: MobileMessage[] }) {
    latestSpeakFrom = useSpeakMessages({
      visibleMessages: messages,
      botId: speakingBot.id,
      members: undefined,
      displayName: speakingBot.name,
      mentionBots: [],
    });
    return null;
  }

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.mocked(getCallSnapshot).mockReturnValue(null);
    vi.mocked(speakText).mockClear();
    vi.mocked(speakQueue).mockClear();
    vi.mocked(blockText).mockReturnValue("read from here");
    await saveSessionToken("fake-token-a");
    root = createRoot(document.createElement("div"));
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  it("does not auto-speak a finished reply while a call is active, and not once it ends", () => {
    vi.mocked(getCallSnapshot).mockReturnValue(activeCall());
    act(() =>
      root.render(
        createElement(AutoSpeakHarness, { snap: snapshot([message("m1", "first reply")]) }),
      ),
    );
    act(() =>
      root.render(
        createElement(AutoSpeakHarness, {
          snap: snapshot([message("m1", "first reply"), message("m2", "second reply")]),
        }),
      ),
    );
    expect(speakText).not.toHaveBeenCalled();

    vi.mocked(getCallSnapshot).mockReturnValue(null);
    act(() =>
      root.render(
        createElement(AutoSpeakHarness, {
          snap: snapshot([message("m1", "first reply"), message("m2", "second reply")]),
        }),
      ),
    );
    // The reply that finished during the call stays unspoken.
    expect(speakText).not.toHaveBeenCalled();

    act(() =>
      root.render(
        createElement(AutoSpeakHarness, {
          snap: snapshot([
            message("m1", "first reply"),
            message("m2", "second reply"),
            message("m3", "third reply"),
          ]),
        }),
      ),
    );
    expect(speakText).toHaveBeenCalledOnce();
    expect(speakText).toHaveBeenCalledWith(
      "third reply",
      expect.objectContaining({ botId: "bot-b" }),
    );
  });

  it("keeps a reply that streamed during a call silent when it completes after hang-up", () => {
    vi.mocked(getCallSnapshot).mockReturnValue(activeCall());
    act(() =>
      root.render(
        createElement(AutoSpeakHarness, { snap: snapshot([message("m1", "first reply")]) }),
      ),
    );
    act(() =>
      root.render(
        createElement(AutoSpeakHarness, {
          snap: snapshot([message("m1", "first reply"), message("m2", "second reply")], "running"),
        }),
      ),
    );
    expect(speakText).not.toHaveBeenCalled();

    vi.mocked(getCallSnapshot).mockReturnValue(null);
    act(() =>
      root.render(
        createElement(AutoSpeakHarness, {
          snap: snapshot([message("m1", "first reply"), message("m2", "second reply")]),
        }),
      ),
    );
    expect(speakText).not.toHaveBeenCalled();
  });

  it("auto-speaks a finished reply when no call is active", () => {
    act(() =>
      root.render(
        createElement(AutoSpeakHarness, { snap: snapshot([message("m1", "first reply")]) }),
      ),
    );
    act(() =>
      root.render(
        createElement(AutoSpeakHarness, {
          snap: snapshot([message("m1", "first reply"), message("m2", "second reply")]),
        }),
      ),
    );
    expect(speakText).toHaveBeenCalledOnce();
    expect(speakText).toHaveBeenCalledWith(
      "second reply",
      expect.objectContaining({ botId: "bot-b" }),
    );
  });

  it("does not start a manual read while a call is active", () => {
    vi.mocked(getCallSnapshot).mockReturnValue(activeCall());
    act(() =>
      root.render(createElement(ManualReadHarness, { messages: [message("m1", "first reply")] })),
    );
    act(() => latestSpeakFrom(message("m2", "second reply")));
    expect(speakQueue).not.toHaveBeenCalled();
  });

  it("reads from a message on request when no call is active", () => {
    act(() =>
      root.render(createElement(ManualReadHarness, { messages: [message("m1", "first reply")] })),
    );
    act(() => latestSpeakFrom(message("m2", "second reply")));
    expect(speakQueue).toHaveBeenCalledOnce();
    expect(vi.mocked(speakQueue).mock.calls[0]?.[0]?.[0]).toMatchObject({
      text: "second reply",
      botId: "bot-b",
      messageId: "m2",
    });
  });

  it("manual read speaks the reply text and skips a steps block", () => {
    const reply = {
      id: "m2",
      role: "bot",
      blocks: [
        { kind: "steps", steps: [{ label: "Web search", count: 2 }] },
        { kind: "text", text: "Here is the answer." },
      ],
    } as unknown as MobileMessage;
    act(() => root.render(createElement(ManualReadHarness, { messages: [reply] })));
    act(() => latestSpeakFrom(reply));
    expect(speakQueue).toHaveBeenCalledOnce();
    expect(vi.mocked(speakQueue).mock.calls[0]?.[0]?.[0]).toMatchObject({
      text: "Here is the answer.",
      botId: "bot-b",
      messageId: "m2",
    });
  });

  it("skips private replies during automatic and queued manual playback", () => {
    const first = message("m1", "first model reply");
    const privateReply: MobileMessage = {
      ...message("m2", "private assistant reply"),
      externalChat: true,
    };
    const last = message("m3", "next model reply");
    act(() => root.render(createElement(AutoSpeakHarness, { snap: snapshot([first]) })));
    act(() =>
      root.render(createElement(AutoSpeakHarness, { snap: snapshot([first, privateReply]) })),
    );
    expect(speakText).not.toHaveBeenCalled();

    act(() =>
      root.render(createElement(ManualReadHarness, { messages: [first, privateReply, last] })),
    );
    act(() => latestSpeakFrom(privateReply));
    expect(speakQueue).not.toHaveBeenCalled();
    act(() => latestSpeakFrom(first));
    expect(speakQueue).toHaveBeenCalledTimes(1);
    expect(vi.mocked(speakQueue).mock.calls[0]?.[0].map(({ text }) => text)).toEqual([
      "first model reply",
      "next model reply",
    ]);
  });

  it("reads the saved description and reference aloud for a feedback receipt", () => {
    const receipt: MobileMessage = {
      ...message("receipt", ""),
      blocks: [
        {
          kind: "feedback_receipt",
          reportKind: "bug",
          description: "The preview stayed blank.",
          reportId: "example-report-1",
        },
      ],
    };
    act(() => root.render(createElement(ManualReadHarness, { messages: [receipt] })));
    act(() => latestSpeakFrom(receipt));
    expect(vi.mocked(speakQueue).mock.calls[0]?.[0]?.[0]).toMatchObject({
      text: "The preview stayed blank.\nReceipt example-report-1",
      messageId: "receipt",
    });
  });
});
