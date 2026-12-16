// @vitest-environment jsdom

import type { Space } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import { act, useState } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import { useSpaceOrder } from "./use-space-order";

const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("@rakazo/ui-web", () => ({ toast }));
vi.mock("../../../lib/query/query", async () => {
  const { QueryClient } = await import("@tanstack/react-query");
  return { queryClient: new QueryClient() };
});

const space = (id: string) => ({ id, name: id }) as unknown as Space;
const refreshBots = vi.fn<() => Promise<void>>();
let reorder: ReturnType<typeof vi.fn<(input: { spaceIds: string[] }) => Promise<{ ok: true }>>>;
let view: {
  spaces: string[];
  moveSpace: (sourceId: string, targetId: string) => void;
  setRaw: (ids: string[]) => void;
};

function Harness({ initial }: { initial: string[] }) {
  const [spaces, setSpaces] = useState(initial.map(space));
  const order = useSpaceOrder({
    rpc: { spaces: { reorder } } as unknown as ReturnType<typeof createSpaceRpc>,
    spaces,
    setSpaces,
    refreshBots,
  });
  view = {
    spaces: order.spaces.map((item) => item.id),
    moveSpace: order.moveSpace,
    setRaw: (ids) => setSpaces(ids.map(space)),
  };
  return null;
}

let root: Root;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  toast.error.mockReset();
  refreshBots.mockReset().mockResolvedValue(undefined);
  reorder = vi.fn();
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Harness initial={["a", "b", "c"]} />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function settle() {
  await act(flush);
}

it("shows the new order at once and keeps it through a stale re-read while the save is out", async () => {
  const saving = deferred<{ ok: true }>();
  reorder.mockReturnValueOnce(saving.promise);
  const reread = deferred<void>();
  refreshBots.mockReturnValueOnce(reread.promise);

  act(() => view.moveSpace("c", "a"));
  await settle();
  expect(view.spaces).toEqual(["c", "a", "b"]);
  expect(reorder).toHaveBeenCalledExactlyOnceWith({ spaceIds: ["c", "a", "b"] });

  // An earlier roster read answers with the order before the move while the save is still out.
  act(() => view.setRaw(["a", "b", "c"]));
  expect(view.spaces).toEqual(["c", "a", "b"]);

  await act(async () => saving.resolve({ ok: true }));
  await settle();
  expect(refreshBots).toHaveBeenCalledOnce();
  expect(view.spaces).toEqual(["c", "a", "b"]);

  await act(async () => reread.resolve());
  await settle();
  expect(view.spaces).toEqual(["c", "a", "b"]);
  expect(toast.error).not.toHaveBeenCalled();
});

it("queues two quick moves and sends the second with both moves", async () => {
  const first = deferred<{ ok: true }>();
  const second = deferred<{ ok: true }>();
  reorder.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

  act(() => {
    view.moveSpace("c", "a");
    view.moveSpace("a", "b");
  });
  await settle();
  expect(view.spaces).toEqual(["c", "b", "a"]);
  expect(reorder).toHaveBeenCalledTimes(1);
  expect(reorder).toHaveBeenLastCalledWith({ spaceIds: ["c", "a", "b"] });

  await act(async () => first.resolve({ ok: true }));
  await settle();
  expect(reorder).toHaveBeenCalledTimes(2);
  expect(reorder).toHaveBeenLastCalledWith({ spaceIds: ["c", "b", "a"] });
  expect(view.spaces).toEqual(["c", "b", "a"]);

  await act(async () => second.resolve({ ok: true }));
  await settle();
  expect(view.spaces).toEqual(["c", "b", "a"]);
  expect(refreshBots).toHaveBeenCalledTimes(2);
  expect(toast.error).not.toHaveBeenCalled();
});

it("returns to the server's order and reports a refused save", async () => {
  const saving = deferred<{ ok: true }>();
  reorder.mockReturnValueOnce(saving.promise);

  act(() => view.moveSpace("a", "c"));
  await settle();
  expect(view.spaces).toEqual(["b", "c", "a"]);

  await act(async () => saving.reject(new Error("Space not available")));
  await settle();
  expect(view.spaces).toEqual(["a", "b", "c"]);
  expect(toast.error).toHaveBeenCalledExactlyOnceWith("Space not available");
  expect(refreshBots).toHaveBeenCalledOnce();
});
