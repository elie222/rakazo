// @vitest-environment jsdom

import type { ThreadSnapshot } from "@rakazo/contracts";
import { foldPeerReplies } from "@rakazo/core";
import type { ComponentProps } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { LiveTranscript } from "./live-transcript";
import type { Transcript } from "./transcript";
import { useThreadState } from "./use-thread-state";

function streamed(text: string): ThreadSnapshot {
  return {
    threadId: "t1",
    botId: "b1",
    cursor: 1,
    olderCursor: null,
    messages: [
      {
        id: "progress:r1",
        threadId: "t1",
        seq: 1,
        role: "bot",
        runId: "r1",
        createdAt: "2026-10-30T12:00:00.000Z",
        blocks: [{ kind: "progress", text }],
      },
    ],
    run: null,
  };
}

const props = {
  scrollRef: { current: null },
  scrollRequest: null,
  followRequest: 0,
  answerableAskIds: new Set<string>(),
  openAskIds: new Set<string>(),
  dismissableAskIds: new Set<string>(),
  workingBots: [],
  peerBot: () => undefined,
} as unknown as ComponentProps<typeof Transcript>;

it("keeps streaming into the reply thread view, which reads React state", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => frames.push(frame));
  HTMLElement.prototype.scrollTo = vi.fn();
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);

  let thread!: ReturnType<typeof useThreadState>;
  function Host({ inChain }: { inChain: boolean }) {
    thread = useThreadState(true);
    return (
      <LiveTranscript
        {...props}
        thread={thread}
        coarseSnapshot={thread.snapshot}
        inChain={inChain}
        transcript={foldPeerReplies(thread.snapshot?.messages ?? [], { includePeerReceipts: true })}
      />
    );
  }
  const show = (inChain: boolean) => act(() => root.render(<Host inChain={inChain} />));
  const stream = (text: string) => {
    act(() => thread.commitSnapshot(streamed(text), true));
    act(() => {
      for (const frame of frames.splice(0)) frame(0);
    });
  };

  show(false);
  act(() => thread.commitSnapshot(streamed("One")));
  stream("One two");
  expect(container.textContent).toContain("One two");

  // Opened mid-stream, before the next frame: the text streamed so far is already there.
  show(true);
  expect(container.textContent).toContain("One two");
  stream("One two three");
  expect(container.textContent).toContain("One two three");

  show(false);
  stream("One two three four");
  expect(container.textContent).toContain("One two three four");

  act(() => root.unmount());
  container.remove();
});
