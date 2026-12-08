// @vitest-environment jsdom

import type { VoiceChatGroup } from "@rakazo/core";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VoiceChatCard } from "./VoiceChatCard";

vi.mock("../../pages/shell/chat/message-cards", () => ({
  ArtifactImage: ({ artifactId, name }: { artifactId: string; name: string }) => (
    <img data-artifact-id={artifactId} alt={name} />
  ),
}));

const marker = {
  id: "marker-1",
  role: "bot",
  blocks: [{ kind: "voice_call" as const, title: "Booked a flight", farewell: "Talk soon" }],
};

const group: VoiceChatGroup = {
  kind: "voiceChat",
  key: "call:call-1",
  callId: "call-1",
  messages: [
    { id: "user-1", role: "user", blocks: [{ kind: "text", text: "book the flight" }] },
    { id: "bot-1", role: "bot", blocks: [{ kind: "text", text: "Booked." }] },
    marker,
  ],
  marker,
};

describe("VoiceChatCard", () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
    vi.useRealTimers();
  });

  function render(revealMessageId?: string) {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    act(() => {
      root?.render(<VoiceChatCard group={group} revealMessageId={revealMessageId} />);
    });
    return container;
  }

  it("stays collapsed until a jump targets a message inside it", () => {
    const collapsed = render();
    expect(collapsed.querySelector("[data-message-id]")).toBeNull();
    expect(collapsed.querySelector("button")?.getAttribute("aria-expanded")).toBe("false");

    act(() => root?.unmount());
    container?.remove();
    const opened = render("user-1");
    expect(opened.querySelector("button")?.getAttribute("aria-expanded")).toBe("true");
    expect(opened.querySelector('[data-message-id="user-1"]')?.textContent).toBe("book the flight");
    expect(opened.querySelector('[data-message-id="bot-1"]')?.textContent).toBe("Booked.");
    expect(opened.querySelector('[data-message-id="marker-1"]')).not.toBeNull();

    act(() => {
      root?.render(<VoiceChatCard group={group} />);
    });
    expect(opened.querySelector("button")?.getAttribute("aria-expanded")).toBe("true");
    expect(opened.querySelector('[data-message-id="user-1"]')).not.toBeNull();
  });

  it("shows the bot's missed call with a way to call back", () => {
    const onCallBack = vi.fn();
    const missed: VoiceChatGroup = {
      kind: "voiceChat",
      key: "call:call-2",
      callId: "call-2",
      messages: [
        {
          id: "request-1",
          role: "bot",
          blocks: [
            {
              kind: "call_request",
              callId: "call-2",
              reason: "3 reminders without a reply",
              opening: "Hi!",
              status: "missed",
              expiresAt: "2026-10-14T18:30:45Z",
            },
          ],
        },
      ],
    };
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    act(() => root?.render(<VoiceChatCard group={missed} onCallBack={onCallBack} />));

    expect(container.textContent).toContain("Missed call");
    expect(container.textContent).toContain("3 reminders without a reply");
    const callBack = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Call back",
    );
    act(() => callBack?.click());
    expect(onCallBack).toHaveBeenCalledOnce();
  });

  it("shows an answered call from the bot with its length and spoken opening", () => {
    const answered: VoiceChatGroup = {
      kind: "voiceChat",
      key: "call:call-3",
      callId: "call-3",
      messages: [
        {
          id: "request-2",
          role: "bot",
          blocks: [
            {
              kind: "call_request",
              callId: "call-3",
              reason: "Send the report",
              opening: "Hi, it's about the report.",
              status: "answered",
              expiresAt: "2026-10-14T18:30:45Z",
              durationSeconds: 42,
            },
          ],
        },
        { id: "user-2", role: "user", blocks: [{ kind: "text", text: "On it" }] },
      ],
    };
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    act(() => root?.render(<VoiceChatCard group={answered} />));

    expect(container.textContent).toContain("Incoming call");
    expect(container.textContent).toContain("0:42");
    act(() => container?.querySelector<HTMLButtonElement>("button[aria-expanded]")?.click());
    expect(container.textContent).toContain("Hi, it's about the report.");
    expect(container.textContent).toContain("On it");
  });

  function ringingGroup(status: "ringing" | "answered"): VoiceChatGroup {
    return {
      kind: "voiceChat",
      key: "call:call-4",
      callId: "call-4",
      messages: [
        {
          id: "request-4",
          role: "bot",
          blocks: [
            {
              kind: "call_request",
              callId: "call-4",
              reason: "Send the report",
              opening: "Hi!",
              status,
              expiresAt: "2026-10-14T18:30:45Z",
              ...(status === "answered" ? { durationSeconds: 42 } : {}),
            },
          ],
        },
      ],
    };
  }

  function renderCard(next: VoiceChatGroup) {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    act(() => root?.render(<VoiceChatCard group={next} />));
    return container;
  }

  it("turns a ringing call into a missed call when it rings out, without a server update", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-14T18:30:00Z"));
    const card = renderCard(ringingGroup("ringing"));
    expect(card.textContent).toContain("Calling you…");

    act(() => vi.advanceTimersByTime(44_000));
    expect(card.textContent).toContain("Calling you…");

    act(() => vi.advanceTimersByTime(1_000));
    expect(card.textContent).toContain("Missed call");
    expect(card.textContent).not.toContain("Calling you…");
  });

  it("schedules no timer for a call that is no longer ringing", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-14T18:30:00Z"));
    renderCard(ringingGroup("answered"));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shows a picture a call turn carried, so an attachment-only turn is not blank", () => {
    const withPicture: VoiceChatGroup = {
      kind: "voiceChat",
      key: "call:call-3",
      callId: "call-3",
      messages: [
        { id: "bot-1", role: "bot", blocks: [{ kind: "text", text: "Here is the chart" }] },
        {
          id: "bot-2",
          role: "bot",
          blocks: [
            { kind: "image", artifactId: "art-1", mimeType: "image/png", name: "chart.png" },
          ],
        },
        marker,
      ],
      marker,
    };
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    act(() =>
      root?.render(<VoiceChatCard group={withPicture} artifactTarget={{ botId: "bot-1" }} />),
    );
    const card = container;

    act(() => card.querySelector<HTMLButtonElement>("button")?.click());

    const picture = card.querySelector<HTMLImageElement>('img[data-artifact-id="art-1"]');
    expect(picture?.getAttribute("alt")).toBe("chart.png");
    // The turn that carried only a picture still occupies a row in the transcript.
    expect(card.querySelector('[data-message-id="bot-2"]')).not.toBeNull();
    expect(card.querySelector('[data-message-id="bot-2"]')?.textContent).toContain(
      "(image: chart.png)",
    );
  });
});
