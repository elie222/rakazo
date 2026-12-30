// @vitest-environment ctrl-dom
import { deferred } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useSideChats } from "./use-side-chats";

it("does not replace the new chat's panel when the previous start finishes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const pending = deferred<{ id: string }>();
  const rpc = {
    threads: { sideChats: async () => [], startSideChat: () => pending.promise },
  } as unknown as Parameters<typeof useSideChats>[0];
  const setPanel = vi.fn();
  const client = new QueryClient();
  const root = createRoot(document.createElement("div"));
  let start: ReturnType<typeof useSideChats>["start"];
  function Chat({ id }: { id: string }) {
    const view = {
      activeSnapshot: { botId: id, threadId: id },
      transcript: { messages: [{ id: "message" }] },
    } as unknown as Parameters<typeof useSideChats>[2];
    start = useSideChats(rpc, "user", view, setPanel).start;
    return null;
  }
  const show = (id: string) =>
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <Chat id={id} />
        </QueryClientProvider>,
      ),
    );
  try {
    show("a");
    const started = start!("");
    show("b");
    await act(async () => {
      pending.resolve({ id: "side" });
      await started;
    });
    expect(setPanel).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    client.clear();
    vi.unstubAllGlobals();
  }
});
