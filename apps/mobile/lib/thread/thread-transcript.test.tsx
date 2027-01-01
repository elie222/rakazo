// @vitest-environment ctrl-dom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { MobileMessage } from "../api/mobile-types";
import { useThreadTranscript } from "./thread-transcript";

it("keeps an announcement visible until the pinned window reaches its reply", () => {
  const messages: MobileMessage[] = [
    {
      id: "notice",
      seq: 1,
      role: "bot",
      botId: "speaker",
      blocks: [{ kind: "child_bot", botId: "child", name: "Helper", status: "created" }],
    },
    {
      id: "reply",
      seq: 3,
      role: "bot",
      botId: "speaker",
      blocks: [{ kind: "text", text: "Ready" }],
    },
  ];
  let transcript: ReturnType<typeof useThreadTranscript>;
  function Probe({ cursor }: { cursor: number | null }) {
    transcript = useThreadTranscript(messages, false, cursor, "me");
    return null;
  }
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  try {
    act(() => root.render(createElement(Probe, { cursor: 1 })));
    expect(transcript!.visibleMessages.map((message) => message.id)).toEqual(["notice"]);
    act(() => root.render(createElement(Probe, { cursor: null })));
    expect(transcript!.visibleMessages.map((message) => message.id)).toEqual(["reply"]);
    expect(transcript!.reactionView.foldedInto.get("notice")).toBe("reply");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
