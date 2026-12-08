// @vitest-environment jsdom

import { createThreadView } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { rpc } from "../api/api";
import type { MobileSnapshot } from "../api/mobile-types";
import type { ThreadListScroll } from "./scroll/thread-list-scroll";
import { useThreadSnapshot } from "./thread-history";
import { useThreadPaging } from "./thread-paging";

vi.mock("../api/api", () => ({
  rpc: vi.fn(),
}));
vi.mock("../api/user-error", () => ({
  errorText: (_error: unknown, fallback: string) => fallback,
}));
vi.mock("../preferences/response-streaming", () => ({
  getCachedResponseStreamingEnabled: () => false,
  subscribeResponseStreaming: () => () => {},
}));

const snapshot: MobileSnapshot = {
  threadId: "thread-1",
  cursor: 2,
  olderCursor: 1,
  run: null,
  messages: [],
};

function mount() {
  const probe = {} as {
    history: ReturnType<typeof useThreadSnapshot>;
    paging: ReturnType<typeof useThreadPaging>;
  };
  const setError = vi.fn();
  let botId = "bot-1";
  function Probe() {
    const history = useThreadSnapshot();
    const paging = useThreadPaging({
      history,
      scroll: { hasJumpedWindow: false } as ThreadListScroll,
      botId,
      visibleMessages: [],
      anchor: 0,
      setError,
      showLatest: vi.fn(),
    });
    probe.history = history;
    probe.paging = paging;
    return null;
  }
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<Probe />));
  act(() => probe.history.commitView(createThreadView(snapshot, "live")));
  return {
    probe,
    setError,
    switchThread() {
      act(() => {
        botId = "bot-2";
        // The live thread switch invalidates pending history before committing its snapshot.
        probe.history.historyEpoch.current += 1;
        probe.history.commitView(createThreadView({ ...snapshot, threadId: "thread-2" }, "live"));
        root.render(<Probe />);
      });
    },
    unmount() {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    },
  };
}

describe("mobile older message paging", () => {
  beforeEach(() => {
    vi.mocked(rpc).mockReset();
  });
  it("ignores a failure after clearing and still reports a later current failure", async () => {
    const first = deferred<never>();
    const second = deferred<never>();
    vi.mocked(rpc).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { probe, setError, unmount } = mount();
    try {
      let pending!: Promise<void>;
      act(() => {
        pending = probe.paging.loadOlderMessages();
      });
      act(() => probe.history.clear());
      await act(async () => {
        first.reject(new Error("failed"));
        await pending;
      });
      expect(setError).not.toHaveBeenCalled();
      expect(probe.history.snap?.messages).toEqual([]);
      expect(probe.history.snap?.olderCursor).toBeNull();
      expect(probe.paging.loadingOlder).toBe(false);
      expect(probe.history.loadingOlderContent.current).toBe(false);

      act(() => probe.history.commitView(createThreadView(snapshot, "live")));
      act(() => {
        pending = probe.paging.loadOlderMessages();
      });
      await act(async () => {
        second.reject(new Error("failed"));
        await pending;
      });
      expect(setError).toHaveBeenCalledExactlyOnceWith("Could not load earlier messages");
    } finally {
      unmount();
    }
  });

  it("ignores a failure after switching threads", async () => {
    const request = deferred<never>();
    vi.mocked(rpc).mockReturnValueOnce(request.promise);
    const { probe, setError, switchThread, unmount } = mount();
    try {
      let pending!: Promise<void>;
      act(() => {
        pending = probe.paging.loadOlderMessages();
      });
      switchThread();
      await act(async () => {
        request.reject(new Error("failed"));
        await pending;
      });
      expect(setError).not.toHaveBeenCalled();
      expect(probe.history.snap?.threadId).toBe("thread-2");
      expect(probe.paging.loadingOlder).toBe(false);
      expect(probe.history.loadingOlderContent.current).toBe(false);
    } finally {
      unmount();
    }
  });

  it("ignores a failure after the pinned window changes", async () => {
    const request = deferred<never>();
    vi.mocked(rpc).mockReturnValueOnce(request.promise);
    const { probe, setError, unmount } = mount();
    try {
      let pending!: Promise<void>;
      act(() => {
        pending = probe.paging.loadOlderMessages();
      });
      act(() => {
        probe.history.pinnedScrollTarget.current = {
          messageId: "other",
          threadId: "thread-1",
        };
      });
      await act(async () => {
        request.reject(new Error("failed"));
        await pending;
      });
      expect(setError).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });
});
