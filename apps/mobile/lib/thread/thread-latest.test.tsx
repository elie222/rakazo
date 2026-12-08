// @vitest-environment jsdom

import type { ThreadScrollState } from "@rakazo/core";
import {
  appendJumpedNewerPage,
  createThreadView,
  leaveJumpedWindow,
  openJumpedWindow,
} from "@rakazo/core";
import { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { ThreadScrollBehavior } from "./scroll/thread-scroll";
import type { MobileThreadView } from "./thread-history";
import { ThreadJumpAnchor } from "./thread-jump";
import type { PinnedScrollTarget } from "./thread-window";
import { showLatestThread } from "./thread-window";

vi.mock("../api/api", () => ({ rpc: vi.fn() }));
vi.mock("../api/verified-scope", () => ({ isVerifiedScopeCurrent: () => true }));
vi.mock("../inbox/saved-chats", () => ({ liveSavedChatsScope: async () => ({}) }));

function page(seqs: number[]) {
  return {
    threadId: "thread-1",
    olderCursor: 1,
    messages: seqs.map((seq) => ({ id: `message-${seq}`, seq })),
  };
}

describe("mobile jump to latest", () => {
  it.each(["no newer gap", "newer pages closed the gap"])(
    "leaves a pinned page with %s",
    (scenario) => {
      const latest = createThreadView(page([4, 5]), "live");
      const opened = openJumpedWindow(latest, page([1, 2]));
      const bridged =
        scenario === "no newer gap"
          ? openJumpedWindow(latest, page([4, 5]))
          : appendJumpedNewerPage(opened, page([2, 3, 4, 5]));
      expect(bridged.jumpedWindow).toBeNull();
      expect(leaveJumpedWindow(bridged)).toBe(bridged);
      const initialView = bridged as unknown as MobileThreadView;

      function Probe() {
        const [view, setView] = useState<MobileThreadView>(initialView);
        const viewRef = useRef<MobileThreadView | null>(view);
        viewRef.current = view;
        const pinnedScrollTarget = useRef<PinnedScrollTarget | null>({
          messageId: "message-4",
          threadId: "thread-1",
        });
        const jumpScrollTarget = useRef<string | null>("message-4");
        const [scrollState, setThreadScrollState] = useState<ThreadScrollState>({
          detached: false,
          unread: false,
        });
        const thread = {
          pinnedScrollTarget,
          joinPinnedAfterLayout: useRef<number | null>(0),
          jumpScrollTarget,
          jumpAnchor: useRef(new ThreadJumpAnchor()),
          scrollBehavior: useRef(new ThreadScrollBehavior()),
          viewRef,
          setThreadScrollState,
          commitView: (next: MobileThreadView | null) => {
            viewRef.current = next;
            if (next) setView(next);
          },
        };
        const pinned =
          pinnedScrollTarget.current != null ||
          jumpScrollTarget.current != null ||
          view.jumpedWindow != null;
        return (
          <>
            <div
              data-list={pinned ? "pinned" : "live"}
              data-expanded={String(view.expandedHistory)}
            >
              {view.live.messages.length}
            </div>
            {pinned || scrollState.detached ? (
              <button type="button" onClick={() => showLatestThread(thread)}>
                Jump to latest
              </button>
            ) : null}
          </>
        );
      }

      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      const container = document.createElement("div");
      const root = createRoot(container);
      try {
        act(() => root.render(<Probe />));
        expect(container.querySelector('[data-list="pinned"]')).not.toBeNull();
        act(() => container.querySelector("button")!.click());
        const liveNode = container.querySelector('[data-list="live"]');
        expect(liveNode).not.toBeNull();
        expect(liveNode?.getAttribute("data-expanded")).toBe("false");
        expect(container.querySelector("button")).toBeNull();
      } finally {
        act(() => root.unmount());
        vi.unstubAllGlobals();
      }
    },
  );
});
