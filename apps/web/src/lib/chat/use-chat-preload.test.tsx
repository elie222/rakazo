// @vitest-environment ctrl-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { ChatTarget, SpaceQueries } from "../query/query";
import { queryClient } from "../query/query";
import type { RpcClient } from "../query/rpc";
import { useChatPreload } from "./preload-chats";

it("warms the first available sidebar targets after an empty render", async () => {
  const get = vi.fn(async () => ({ threadId: "thread", cursor: 1, messages: [] }));
  const rpc = { threads: { get } } as unknown as RpcClient;
  const queries = {
    threads: { get: { queryKey: ({ input }: { input: ChatTarget }) => ["late", input] } },
  } as unknown as SpaceQueries;
  function Sidebar({ targets }: { targets: ChatTarget[] }) {
    useChatPreload({ ready: true, spaceId: "space", userId: undefined, queries, rpc, targets });
    return null;
  }
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Sidebar targets={[]} />));
    await act(async () => root.render(<Sidebar targets={[{ botId: "first" }]} />));
    expect(get).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    queryClient.clear();
    vi.unstubAllGlobals();
  }
});
