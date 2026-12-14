import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./query/rpc", () => {
  // Query keys walk the client's procedure paths; these tests never call through it.
  const client = (): unknown => new Proxy(() => undefined, { get: () => client() });
  return {
    rpc: { bootstrap: vi.fn() },
    selectedSpaceId: vi.fn(),
    createSpaceRpc: client,
    rpcForSpace: client,
  };
});
vi.mock("./platform/performance", () => ({ markOnce: vi.fn() }));

import { rpc, selectedSpaceId } from "./query/rpc";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("the first load of a group link", () => {
  it("asks which Space holds the group, and asks again for another group", async () => {
    vi.stubGlobal("window", { location: { pathname: "/app/g/group-1" } });
    const first = { me: {}, groupSpaceId: "space-b" } as Awaited<ReturnType<typeof rpc.bootstrap>>;
    vi.mocked(rpc.bootstrap).mockReset().mockResolvedValue(first);
    const { takeInitialBootstrap } = await import("./bootstrap");
    expect(rpc.bootstrap).toHaveBeenCalledWith({ groupId: "group-1" });
    await expect(takeInitialBootstrap(undefined, "group-1")).resolves.toEqual(first);
    expect(rpc.bootstrap).toHaveBeenCalledTimes(1);
  });

  it("does not answer for a group it did not ask about", async () => {
    vi.stubGlobal("window", { location: { pathname: "/app/g/group-1" } });
    vi.mocked(rpc.bootstrap)
      .mockReset()
      .mockResolvedValue({ me: {} } as Awaited<ReturnType<typeof rpc.bootstrap>>);
    const { takeInitialBootstrap } = await import("./bootstrap");
    await takeInitialBootstrap(undefined, "group-2");
    expect(rpc.bootstrap).toHaveBeenLastCalledWith({ groupId: "group-2" });
    expect(rpc.bootstrap).toHaveBeenCalledTimes(2);
  });
});

describe("switching spaces in place", () => {
  it("loads the other space under its own header and leaves it for the shell", async () => {
    vi.stubGlobal("window", { location: { pathname: "/sign-in" } });
    const other = { me: {} } as Awaited<ReturnType<typeof rpc.bootstrap>>;
    vi.mocked(rpc.bootstrap).mockReset().mockResolvedValue(other);
    const { primeSpaceBootstrap, takeInitialBootstrap } = await import("./bootstrap");
    await primeSpaceBootstrap("space-b", "bot-b");
    vi.mocked(selectedSpaceId).mockReturnValue("space-b");
    expect(rpc.bootstrap).toHaveBeenCalledWith(
      { botId: "bot-b" },
      { context: { spaceId: "space-b" } },
    );
    await expect(takeInitialBootstrap("bot-b")).resolves.toBe(other);
    expect(rpc.bootstrap).toHaveBeenCalledTimes(1);
  });

  it("never hands a discarded switch's bootstrap to a later shell", async () => {
    vi.stubGlobal("window", { location: { pathname: "/sign-in" } });
    vi.mocked(rpc.bootstrap)
      .mockReset()
      .mockResolvedValue({ me: {} } as Awaited<ReturnType<typeof rpc.bootstrap>>);
    const { discardPrimedBootstrap, primeSpaceBootstrap, takeInitialBootstrap } = await import(
      "./bootstrap"
    );
    const primed = primeSpaceBootstrap("space-b", "bot-b");
    discardPrimedBootstrap(primed);
    await takeInitialBootstrap("bot-b");
    expect(rpc.bootstrap).toHaveBeenLastCalledWith({ botId: "bot-b" });
    expect(rpc.bootstrap).toHaveBeenCalledTimes(2);
  });
});

describe("revisiting a space", () => {
  it("opens a visited space through any of its chats, not only the one it was left on", async () => {
    vi.stubGlobal("window", { location: { pathname: "/sign-in" } });
    vi.mocked(rpc.bootstrap)
      .mockReset()
      .mockResolvedValue({ me: {} } as Awaited<ReturnType<typeof rpc.bootstrap>>);
    const { queryClient, spaceSeedKey } = await import("./query/query");
    const { peekBootstrapSeed, primeSpaceBootstrap } = await import("./bootstrap");
    // Left while showing bot-b1; the switch back targets bot-b2.
    const left = { me: { spaceId: "space-b" }, thread: { botId: "bot-b1" } } as Awaited<
      ReturnType<typeof rpc.bootstrap>
    >;
    queryClient.setQueryData(spaceSeedKey("user-a", "space-b"), left);
    const seed = queryClient.getQueryData(spaceSeedKey("user-a", "space-b"));
    void primeSpaceBootstrap("space-b", "bot-b2", seed);
    vi.mocked(selectedSpaceId).mockReturnValue("space-b");
    expect(peekBootstrapSeed("bot-b2")).toBe(left);
    expect(queryClient.getQueryData(spaceSeedKey("user-b", "space-b"))).toBeUndefined();
    queryClient.clear();
  });

  it("never seeds a shell for another space", async () => {
    vi.stubGlobal("window", { location: { pathname: "/sign-in" } });
    vi.mocked(rpc.bootstrap)
      .mockReset()
      .mockResolvedValue({ me: {} } as Awaited<ReturnType<typeof rpc.bootstrap>>);
    const { peekBootstrapSeed, primeSpaceBootstrap } = await import("./bootstrap");
    void primeSpaceBootstrap("space-b", "bot-b", {} as Awaited<ReturnType<typeof rpc.bootstrap>>);
    vi.mocked(selectedSpaceId).mockReturnValue("space-c");
    expect(peekBootstrapSeed("bot-b")).toBeUndefined();
  });
});

describe("primed space isolation", () => {
  it("drops another space's group bootstrap and requests the selected space", async () => {
    vi.stubGlobal("window", { location: { pathname: "/sign-in" } });
    vi.mocked(selectedSpaceId).mockReturnValue("space-a");
    const other = { me: { labs: ["board"], maxUploadSizeBytes: 1234 } } as Awaited<
      ReturnType<typeof rpc.bootstrap>
    >;
    const current = { me: {} } as Awaited<ReturnType<typeof rpc.bootstrap>>;
    vi.mocked(rpc.bootstrap).mockReset().mockResolvedValueOnce(other).mockResolvedValue(current);
    const { primeSpaceBootstrap, takeInitialBootstrap, getLabs } = await import("./bootstrap");
    await primeSpaceBootstrap("space-b");
    await expect(takeInitialBootstrap()).resolves.toBe(current);
    expect(rpc.bootstrap).toHaveBeenLastCalledWith({});
    expect(rpc.bootstrap).toHaveBeenCalledTimes(2);
    expect(getLabs()).toEqual([]);
  });

  it("applies a saved Labs list to subscribers at once", async () => {
    vi.stubGlobal("window", { location: { pathname: "/sign-in" } });
    const { getLabs, setLabs, subscribeLabs } = await import("./bootstrap");
    const listener = vi.fn();
    subscribeLabs(listener);
    setLabs(["board"]);
    expect(getLabs()).toEqual(["board"]);
    expect(listener).toHaveBeenCalledOnce();
  });
});
