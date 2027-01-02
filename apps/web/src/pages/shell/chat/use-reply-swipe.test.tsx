// @vitest-environment ctrl-dom
import type { ThreadMessage } from "@rakazo/contracts";
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useReplySwipe } from "./use-reply-swipe";

it("clears a swipe when the loaded image replaces the touched filename", async () => {
  const message: ThreadMessage = {
    id: "image",
    threadId: "thread",
    role: "bot",
    seq: 1,
    createdAt: "2026-01-01T00:00:00Z",
    blocks: [{ kind: "image", artifactId: "photo", mimeType: "image/png", name: "Sunset" }],
  };
  const reply = vi.fn();
  function Bubble({ loaded }: { loaded: boolean }) {
    const swipe = useReplySwipe(useRef(null), reply);
    return (
      <div {...swipe(message)}>
        {loaded ? (
          <button type="button" data-message-attachment>
            <img alt="Sunset" />
          </button>
        ) : (
          <div>Sunset</div>
        )}
      </div>
    );
  }
  const host = document.body.appendChild(document.createElement("div"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Bubble loaded={false} />));
    const frame = host.firstElementChild!;
    const filename = frame.firstElementChild!;
    function touch(type: string, pageX: number) {
      const points = [{ pageX, pageY: 100 } as Touch];
      filename.dispatchEvent(
        new TouchEvent(type, {
          bubbles: true,
          touches: type === "touchend" ? [] : points,
          changedTouches: points,
        }),
      );
    }
    touch("touchstart", 100);
    touch("touchmove", 170);
    expect(frame.hasAttribute("data-reply-ready")).toBe(true);
    await act(async () => root.render(<Bubble loaded />));
    touch("touchend", 170);
    expect(reply).not.toHaveBeenCalled();
    expect(frame.hasAttribute("data-reply-ready")).toBe(false);
    expect((frame as HTMLElement).style.translate).toBe("");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    host.remove();
  }
});
