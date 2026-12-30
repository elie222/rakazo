// @vitest-environment ctrl-dom

import type { Bot, ThreadMessage, ThreadSnapshot } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { act, useRef } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useReadAloud } from "./use-read-aloud";

const speakerMock = vi.hoisted(() => ({
  speak: vi.fn(async (): Promise<string | undefined> => undefined),
  stop: vi.fn(),
  subscribe: (listener: (snapshot: { status: string }) => void) => {
    listener({ status: "idle" });
    return () => {};
  },
  isSpeaking: () => false,
}));
const speak = speakerMock.speak;

const NOT_READY = "Add a voice provider key and pick a voice in Voice settings.";
vi.mock("../../../lib/calls/tts", () => ({
  speaker: speakerMock,
  voiceNotReadyText: () => NOT_READY,
}));
const toastError = vi.hoisted(() => vi.fn());
const toastDismiss = vi.hoisted(() => vi.fn());
vi.mock("@rakazo/ui-web", () => ({ toast: { error: toastError, dismiss: toastDismiss } }));

const speaking: Bot = { id: "bot-b", autoSpeak: true } as unknown as Bot;

function message(id: string, text: string, runId?: string): ThreadMessage {
  return { id, role: "bot", runId, blocks: [{ kind: "text", text }] } as unknown as ThreadMessage;
}

function snapshot(messages: ThreadMessage[]): ThreadSnapshot {
  return { botId: "bot-b", messages } as unknown as ThreadSnapshot;
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let latest: ReturnType<typeof useReadAloud>;

type ReadProps = {
  snapshot: ThreadSnapshot;
  callBotId?: string;
  openVoiceSettings?: () => void;
  sentRunIds?: ReadonlySet<string>;
  pendingSendBotId?: string;
};
const noSentRuns = new Set<string>();

function renderRead(props: ReadProps) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  rerenderRead(props);
}

function rerenderRead(props: ReadProps) {
  act(() => {
    root?.render(<ReadHarness {...props} />);
  });
}

function ReadHarness({
  snapshot,
  callBotId,
  openVoiceSettings = () => {},
  sentRunIds = noSentRuns,
  pendingSendBotId,
}: ReadProps) {
  const sentRunIdsRef = useRef(sentRunIds);
  sentRunIdsRef.current = sentRunIds;
  latest = useReadAloud({
    active: speaking,
    snapshot,
    callBotId,
    sentRunIds: sentRunIdsRef,
    pendingSendBotId,
    activeBotId: { current: speaking.id },
    openVoiceSettings,
  });
  return null;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

it("does not auto-speak a reply while a call with another bot is active", () => {
  const first = snapshot([message("m1", "first reply")]);
  renderRead({ snapshot: first });
  rerenderRead({
    snapshot: snapshot([message("m1", "first reply"), message("m2", "second reply")]),
    callBotId: "bot-a",
  });
  expect(speak).not.toHaveBeenCalled();
  // The reply that arrived during the call stays marked spoken, not queued.
  rerenderRead({
    snapshot: snapshot([message("m1", "first reply"), message("m2", "second reply")]),
  });
  expect(speak).not.toHaveBeenCalled();
});

it("auto-speaks a new reply when no call is active", () => {
  renderRead({ snapshot: snapshot([message("m1", "first reply")]) });
  rerenderRead({
    snapshot: snapshot([message("m1", "first reply"), message("m2", "second reply")]),
  });
  expect(speak).toHaveBeenCalledWith("second reply", { botId: "bot-b", messageId: "m2" });
});

it("skips a private reply on arrival and on manual read after disconnect", () => {
  const first = message("m1", "first reply");
  const privateReply = { ...message("m2", "private assistant reply"), externalChat: true } as const;
  renderRead({ snapshot: snapshot([first]) });
  rerenderRead({ snapshot: snapshot([first, privateReply]) });
  act(() => latest.speakMessage(privateReply));
  expect(speak).not.toHaveBeenCalled();

  rerenderRead({ snapshot: snapshot([first, privateReply, message("m3", "model reply")]) });
  expect(speak).toHaveBeenCalledExactlyOnceWith("model reply", {
    botId: "bot-b",
    messageId: "m3",
  });
});

it("silently handles a hidden tab's remote reply and still reads new visible replies", () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const first = message("m1", "first reply");
  const remote = message("m2", "remote reply", "remote-run");
  renderRead({ snapshot: snapshot([first]) });
  rerenderRead({ snapshot: snapshot([first, remote]), sentRunIds: new Set(["local-run"]) });
  expect(speak).not.toHaveBeenCalled();

  visibility.mockReturnValue("visible");
  rerenderRead({ snapshot: snapshot([first, remote]) });
  expect(speak).not.toHaveBeenCalled();

  rerenderRead({ snapshot: snapshot([first, remote, message("m3", "visible reply")]) });
  expect(speak).toHaveBeenCalledExactlyOnceWith("visible reply", {
    botId: "bot-b",
    messageId: "m3",
  });
});

it("auto-speaks its own reply in a hidden tab", () => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const first = message("m1", "first reply");
  renderRead({ snapshot: snapshot([first]) });
  rerenderRead({
    snapshot: snapshot([first, message("m2", "local reply", "local-run")]),
    sentRunIds: new Set(["local-run"]),
  });
  expect(speak).toHaveBeenCalledExactlyOnceWith("local reply", {
    botId: "bot-b",
    messageId: "m2",
  });
});

it.each(["local-run", "remote-run"])(
  "checks a hidden reply against a pending send receipt for %s",
  (receivedRunId) => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const first = message("m1", "first reply");
    const finished = snapshot([first, message("m2", "reply", "local-run")]);
    renderRead({ snapshot: snapshot([first]), pendingSendBotId: "bot-b" });
    rerenderRead({ snapshot: finished, pendingSendBotId: "bot-b" });
    expect(speak).not.toHaveBeenCalled();

    if (receivedRunId === "remote-run") visibility.mockReturnValue("visible");
    rerenderRead({ snapshot: finished, sentRunIds: new Set([receivedRunId]) });
    expect(speak).toHaveBeenCalledTimes(receivedRunId === "local-run" ? 1 : 0);
  },
);

it("does not restart a manual read when its hidden reply gets a send receipt", () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const reply = message("m2", "reply", "local-run");
  const finished = snapshot([reply]);
  renderRead({ snapshot: snapshot([]), pendingSendBotId: speaking.id });
  rerenderRead({ snapshot: finished, pendingSendBotId: speaking.id });
  visibility.mockReturnValue("visible");
  act(() => latest.speakMessage(reply));
  expect(speak).toHaveBeenCalledTimes(1);
  rerenderRead({ snapshot: finished, sentRunIds: new Set(["local-run"]) });
  expect(speak).toHaveBeenCalledTimes(1);
});

it("does not start a manual read while a call is active", () => {
  renderRead({ snapshot: snapshot([message("m1", "first reply")]), callBotId: "bot-a" });
  act(() => latest.speakMessage(message("m2", "spoken words")));
  expect(speak).not.toHaveBeenCalled();
});

it("reads a message on request in a hidden tab when no call is active", () => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  renderRead({ snapshot: snapshot([message("m1", "first reply")]) });
  act(() => latest.speakMessage(message("m2", "spoken words")));
  expect(speak).toHaveBeenCalledWith("spoken words", { botId: "bot-b", messageId: "m2" });
});

type ToastOptions = { id: string; action?: { label: string; onClick: () => void } };

it("offers Voice settings from the toast when a manual read finds no voice connected", async () => {
  speak.mockResolvedValueOnce(NOT_READY as never);
  const openVoiceSettings = vi.fn();
  renderRead({ snapshot: snapshot([message("m1", "first reply")]), openVoiceSettings });
  act(() => latest.speakMessage(message("m2", "spoken words")));
  await vi.waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
  const [text, options] = toastError.mock.calls[0] as [string, ToastOptions];
  expect(text).toBe(NOT_READY);
  expect(options.action?.label).toBe("Open Voice settings");
  options.action?.onClick();
  expect(openVoiceSettings).toHaveBeenCalledTimes(1);
});

it("offers Voice settings when an automatic read finds no voice connected", async () => {
  speak.mockResolvedValueOnce(NOT_READY as never);
  const openVoiceSettings = vi.fn();
  renderRead({ snapshot: snapshot([message("m1", "first reply")]), openVoiceSettings });
  rerenderRead({
    snapshot: snapshot([message("m1", "first reply"), message("m2", "second reply")]),
    openVoiceSettings,
  });
  await vi.waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
  const [, options] = toastError.mock.calls[0] as [string, ToastOptions];
  options.action?.onClick();
  expect(openVoiceSettings).toHaveBeenCalledTimes(1);
});

it("opens Voice settings through the latest callback when the toast is clicked after a rerender", async () => {
  speak.mockResolvedValueOnce(NOT_READY as never);
  const stale = vi.fn();
  const latestCallback = vi.fn();
  renderRead({ snapshot: snapshot([message("m1", "first reply")]), openVoiceSettings: stale });
  act(() => latest.speakMessage(message("m2", "spoken words")));
  await vi.waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
  rerenderRead({
    snapshot: snapshot([message("m1", "first reply")]),
    openVoiceSettings: latestCallback,
  });
  const [, options] = toastError.mock.calls[0] as [string, ToastOptions];
  options.action?.onClick();
  expect(stale).not.toHaveBeenCalled();
  expect(latestCallback).toHaveBeenCalledTimes(1);
});

it("keeps other read-aloud failures as a plain toast", async () => {
  speak.mockResolvedValueOnce("Could not play that clip." as never);
  renderRead({ snapshot: snapshot([message("m1", "first reply")]), openVoiceSettings: vi.fn() });
  act(() => latest.speakMessage(message("m2", "spoken words")));
  await vi.waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
  const [text, options] = toastError.mock.calls[0] as [string, ToastOptions];
  expect(text).toBe("Could not play that clip.");
  // Set explicitly: the shared toast id keeps an earlier toast's action unless it is cleared.
  expect(options).toHaveProperty("action", undefined);
});

it("dismisses its toast when the shell unmounts", () => {
  renderRead({ snapshot: snapshot([message("m1", "first reply")]) });
  act(() => root?.unmount());
  root = null;
  expect(toastDismiss).toHaveBeenCalledWith("read-aloud-error");
});

it("ignores a read failure that arrives after the shell unmounts", async () => {
  const pending = deferred<string | undefined>();
  speak.mockReturnValueOnce(pending.promise);
  const reply = message("m1", "reply");
  renderRead({ snapshot: snapshot([reply]) });
  act(() => latest.speakMessage(reply));
  act(() => root?.unmount());
  root = null;
  pending.resolve(NOT_READY);
  await pending.promise;
  expect(toastError).not.toHaveBeenCalled();
});
