// @vitest-environment jsdom
import { inSpaceOrder } from "@rakazo/core";
import { deferred, flush } from "@rakazo/core/test-async";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { act, useState } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MobileSpace } from "../api/mobile-types";
import { useSpaceOrder } from "./use-space-order";

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), selection: "space-a" }));

vi.mock("../api/api", () => ({
  currentApiBase: () => "https://app.test",
  selectedSpaceId: () => mocks.selection,
  captureApiRequestContext: async (spaceId: string | null = mocks.selection) => ({
    apiBase: "https://app.test",
    sessionGeneration: 1,
    headers: spaceId ? { "x-rakazo-space-id": spaceId } : {},
  }),
  rpc: mocks.rpc,
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));

type Order = ReturnType<typeof useSpaceOrder>;

const space = (id: string) => ({ id, name: id }) as unknown as MobileSpace;
const loadBots = vi.fn<() => Promise<unknown>>();
const onFailed = vi.fn<(error: unknown) => void>();
let screen: Order;
let setInboxSpaces: Dispatch<SetStateAction<MobileSpace[]>>;
let inboxRequestId: RefObject<number>;

function Harness({ initial }: { initial: MobileSpace[] }) {
  const [spaces, setSpaces] = useState(initial);
  setInboxSpaces = setSpaces;
  screen = useSpaceOrder({ spaces, setSpaces, loadBots, onFailed, inboxRequestId });
  return null;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onFailed.mockReset();
  mocks.rpc.mockReset();
  mocks.selection = "space-a";
  inboxRequestId = { current: 0 };
  loadBots.mockReset().mockResolvedValue(undefined);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<Harness initial={["a", "b", "c"].map(space)} />));
  await settle();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function settle() {
  await act(flush);
}

it("shows the moved order at once, keeps it through a load with the old order, and commits it", async () => {
  const saving = deferred<{ ok: true }>();
  mocks.rpc.mockReturnValue(saving.promise);
  const move = screen.moveSpace!;
  act(() => move("c", "a"));
  expect(screen.spaces.map((entry) => entry.id)).toEqual(["c", "a", "b"]);
  expect(screen.moveSpace).toBeUndefined();
  await settle();
  expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith(
    "spaces/reorder",
    { spaceIds: ["c", "a", "b"] },
    expect.anything(),
  );

  act(() => setInboxSpaces(["a", "b", "c"].map(space)));
  expect(screen.spaces.map((entry) => entry.id)).toEqual(["c", "a", "b"]);

  const reloading = deferred<void>();
  loadBots.mockReturnValue(reloading.promise);
  await act(async () => saving.resolve({ ok: true }));
  await settle();
  expect(loadBots).toHaveBeenCalledOnce();
  // A load requested before the save answers while the reload is still out.
  act(() => setInboxSpaces(["a", "b", "c"].map(space)));
  expect(screen.spaces.map((entry) => entry.id)).toEqual(["c", "a", "b"]);

  act(() => setInboxSpaces(["c", "a", "b"].map(space)));
  await act(async () => reloading.resolve());
  await settle();
  expect(screen.spaces.map((entry) => entry.id)).toEqual(["c", "a", "b"]);
  expect(screen.moveSpace).toBeDefined();
  expect(onFailed).not.toHaveBeenCalled();
});

it("returns to the server's order without invalidating reads or reloading after a refused move", async () => {
  const saving = deferred<{ ok: true }>();
  mocks.rpc.mockReturnValue(saving.promise);
  act(() => screen.moveSpace!("a", "c"));
  expect(screen.spaces.map((entry) => entry.id)).toEqual(["b", "c", "a"]);
  await settle();

  await act(async () => saving.reject(new Error("Space not available")));
  await settle();
  expect(screen.spaces.map((entry) => entry.id)).toEqual(["a", "b", "c"]);
  expect(onFailed).toHaveBeenCalledOnce();
  expect(screen.moveSpace).toBeDefined();
  expect(inboxRequestId.current).toBe(0);
  expect(loadBots).not.toHaveBeenCalled();
});

it("keeps the saved order when the reload fails", async () => {
  mocks.rpc.mockResolvedValue({ ok: true });
  loadBots.mockRejectedValue(new Error("offline"));
  act(() => screen.moveSpace!("c", "a"));
  await settle();
  expect(screen.spaces.map((entry) => entry.id)).toEqual(["c", "a", "b"]);
  expect(screen.moveSpace).toBeDefined();
  expect(onFailed).not.toHaveBeenCalled();
});

it("keeps moveSpace's identity while idle and ignores a move that changes nothing", async () => {
  const move = screen.moveSpace;
  expect(move).toBeDefined();
  act(() => setInboxSpaces(["a", "b", "c"].map(space)));
  expect(screen.moveSpace).toBe(move);
  act(() => {
    move!("a", "a");
    move!("missing", "b");
  });
  await settle();
  expect(mocks.rpc).not.toHaveBeenCalled();
  expect(screen.spaces.map((entry) => entry.id)).toEqual(["a", "b", "c"]);
});

it("sends only the visible organization's Spaces so another organization's newer order survives", async () => {
  const rows = ["a", "b", "c", "d"].map((id, index) => ({
    ...space(id),
    inboxOrganization: index < 2 ? { id: "x", name: "X" } : { id: "y", name: "Y" },
  }));
  // The other organization was reordered more recently, on another device.
  act(() => setInboxSpaces(inSpaceOrder(rows, ["d", "c"])));
  expect(screen.spaces.map((entry) => entry.id)).toEqual(["a", "b", "d", "c"]);

  mocks.rpc.mockResolvedValue({ ok: true });
  act(() => screen.moveSpace!("b", "a"));
  await settle();

  expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith(
    "spaces/reorder",
    { spaceIds: ["b", "a"] },
    expect.anything(),
  );
  expect(screen.spaces.map((entry) => entry.id)).toEqual(["b", "a", "d", "c"]);
});

it.each([false, true])(
  "keeps a same-organization move pending and reports its failure after the selected Space changes (switch=%s)",
  async (switchSpace) => {
    mocks.selection = "space-a";
    const saving = deferred<{ ok: true }>();
    mocks.rpc.mockReturnValueOnce(saving.promise);
    act(() => screen.moveSpace!("c", "a"));
    await settle();
    expect(mocks.rpc).toHaveBeenCalledOnce();
    expect(screen.moveSpace).toBeUndefined();

    if (switchSpace) mocks.selection = "space-b";
    act(() => setInboxSpaces(["a", "b", "c"].map(space)));
    expect(screen.moveSpace).toBeUndefined();
    expect(screen.spaces.map((entry) => entry.id)).toEqual(["c", "a", "b"]);

    await act(async () => saving.reject(new Error("Space unavailable")));
    await settle();
    expect(onFailed).toHaveBeenCalledOnce();
    expect(screen.spaces.map((entry) => entry.id)).toEqual(["a", "b", "c"]);
  },
);

it("invalidates earlier inbox reads before reloading a successful move, and lets the reload's newer order win", async () => {
  const saving = deferred<{ ok: true }>();
  mocks.rpc.mockReturnValue(saving.promise);
  const reloading = deferred<void>();
  let reloadRead = -1;
  loadBots.mockImplementation(() => {
    reloadRead = inboxRequestId.current;
    return reloading.promise;
  });
  const staleRead = inboxRequestId.current;
  act(() => screen.moveSpace!("c", "a"));
  await settle();
  expect(inboxRequestId.current).toBe(staleRead);
  expect(loadBots).not.toHaveBeenCalled();

  await act(async () => saving.resolve({ ok: true }));
  await settle();
  expect(loadBots).toHaveBeenCalledOnce();
  expect(reloadRead).toBe(staleRead + 1);
  expect(inboxRequestId.current).toBe(staleRead + 1);

  // The reload is newer than the move and may carry another device's order.
  act(() => setInboxSpaces(["b", "c", "a"].map(space)));
  await act(async () => reloading.resolve());
  await settle();
  expect(screen.spaces.map((entry) => entry.id)).toEqual(["b", "c", "a"]);
  expect(screen.moveSpace).toBeDefined();
  expect(onFailed).not.toHaveBeenCalled();
});
