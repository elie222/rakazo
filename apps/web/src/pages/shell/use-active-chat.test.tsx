// @vitest-environment ctrl-dom

import type { Bot, Group } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { act, Suspense, startTransition, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useActiveChat } from "./use-active-chat";

it("keeps callbacks and the saved chat on the visible one while a group switch suspends", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const pending = deferred<void>();
  let readTarget!: () => (string | undefined)[];
  let attempted = false;

  function Chat({ groupId, loading }: { groupId?: string; loading?: boolean }) {
    const { active, activeGroup, activeBotId, activeGroupId } = useActiveChat({
      botId: undefined,
      groupId,
      startChat: { botId: "cached" },
      bots: [{ id: "cached", color: "#335599" } as Bot],
      groups: [{ id: "room" } as Group],
      now: 0,
      openSpaceId: "space-a",
    });
    useLayoutEffect(() => {
      readTarget = () => [activeBotId.current, activeGroupId.current];
    }, [activeBotId, activeGroupId]);
    if (loading) {
      attempted = true;
      throw pending.promise;
    }
    return active?.id ?? activeGroup?.id;
  }

  try {
    await act(async () =>
      root.render(
        <Suspense>
          <Chat />
        </Suspense>,
      ),
    );
    const read = readTarget;
    await act(async () => {
      startTransition(() =>
        root.render(
          <Suspense>
            <Chat groupId="room" loading />
          </Suspense>,
        ),
      );
    });
    expect(attempted).toBe(true);
    expect(host.textContent).toBe("cached");
    expect(read()).toEqual(["cached", undefined]);
    expect(localStorage.getItem("rakazo:last-chat")).toBeNull();
    await act(async () =>
      root.render(
        <Suspense>
          <Chat groupId="room" />
        </Suspense>,
      ),
    );
    expect(host.textContent).toBe("room");
    expect(read()).toEqual([undefined, "room"]);
    expect(localStorage.getItem("rakazo:last-chat")).toContain("/app/g/room");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
