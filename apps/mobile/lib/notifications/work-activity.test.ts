import { deferred, flush } from "@rakazo/core/test-async";
import { beforeEach, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  startWorkActivity: vi.fn(async () => undefined),
  startLocalWorkActivity: vi.fn(async () => undefined),
  updateWorkActivity: vi.fn(async () => undefined),
  refreshWorkActivity: vi.fn(async () => false),
  endWorkActivity: vi.fn(async () => undefined),
  endUnfollowedWorkActivity: vi.fn(async (_request: number) => undefined),
  token: undefined as undefined | ((event: { token: string; request?: number }) => void),
  startToken: undefined as undefined | ((event: { token: string }) => void),
  addListener(name: string, callback: (event: { token: string; request?: number }) => void) {
    if (name === "onWorkActivityStartToken") native.startToken = callback;
    else native.token = callback;
    return { remove() {} };
  },
}));
const app = vi.hoisted(() => ({
  appState: undefined as undefined | ((state: string) => void),
  session: undefined as undefined | (() => void),
  token: "session-token",
  generation: 1,
  ready: 1,
  readFails: false,
}));
const rpc = vi.hoisted(() => vi.fn());
const api = vi.hoisted(() => ({
  capture: vi.fn(async (spaceId?: string | null) => ({ spaceId: spaceId ?? "space-1" })),
}));
const live = vi.hoisted(() => ({
  roster: vi.fn(async (_signal: AbortSignal, _onSpaceChange?: (kind: string) => void) => undefined),
  thread: vi.fn(
    async (_cursor: number, _signal: AbortSignal, _requestContext?: { spaceId: string }) =>
      undefined,
  ),
}));

vi.mock("expo-modules-core", () => ({ requireOptionalNativeModule: () => native }));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: {
    addEventListener: (_name: string, callback: (state: string) => void) => {
      app.appState = callback;
      return { remove() {} };
    },
  },
}));
vi.mock("../api/api", () => ({
  rpc,
  selectedSpaceId: () => "space-1",
  subscribeSpaceSelection: () => () => undefined,
  captureApiRequestContext: (spaceId?: string | null) => api.capture(spaceId),
}));
vi.mock("../api/api-live", () => ({
  subscribeRosterSignals: (
    _onSignal: () => void,
    signal: AbortSignal,
    onSpaceChange: (kind: string) => void,
  ) => live.roster(signal, onSpaceChange),
  subscribeThread: (
    _target: unknown,
    cursor: number,
    _onEvent: (event: { type: string }) => void,
    signal: AbortSignal,
    requestContext?: { spaceId: string },
  ) => live.thread(cursor, signal, requestContext),
}));
vi.mock("../api/session", () => ({
  currentSessionGeneration: () => app.generation,
  currentReadySessionGeneration: () => app.ready,
  snapshotSessionToken: async () =>
    app.readFails ? { ok: false } : { ok: true, value: app.token },
  subscribeSessionGeneration: (listener: () => void) => {
    app.session = listener;
    return () => undefined;
  },
}));

const { startWorkActivities, startWorkActivity } = await import("./work-activity");
startWorkActivities();
beforeEach(() => {
  vi.clearAllMocks();
  rpc.mockReset();
  live.roster.mockReset().mockImplementation(
    (signal) =>
      new Promise((_, reject) => {
        signal.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        );
      }),
  );
  live.thread.mockReset().mockImplementation(
    (_cursor, signal) =>
      new Promise((_, reject) => {
        signal.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        );
      }),
  );
  app.token = "session-token";
  app.generation = 1;
  app.ready = 1;
  app.readFails = false;
  native.refreshWorkActivity.mockResolvedValue(false);
});

it("starts the card for the chat just sent to only after the server confirms support", async () => {
  const reply = deferred<{ following: boolean }>();
  rpc.mockReturnValueOnce(reply.promise);
  startWorkActivity({ title: "Planner", spaceId: "space-1", target: { groupId: "group-1" } });
  expect(rpc).toHaveBeenCalledWith("notifications/followWorkActivity", {});
  expect(native.startWorkActivity).not.toHaveBeenCalled();
  reply.resolve({ following: true });
  await flush();
  expect(native.startWorkActivity).toHaveBeenCalledWith("Planner", "space-1", null, "group-1");
  expect(native.startLocalWorkActivity).not.toHaveBeenCalled();
});

it("starts a local card when the server cannot follow it", async () => {
  rpc.mockImplementation(async (path: string) => {
    if (path === "notifications/followWorkActivity") return { following: false };
    if (path === "notifications/workActivity")
      return {
        count: 1,
        waiting: 0,
        rows: [
          {
            status: "working",
            title: "Planner",
            line: "Reading",
            spaceId: "space-1",
            botId: "bot-1",
          },
        ],
      };
    if (path === "threads/get") return { cursor: 12 };
    throw new Error(path);
  });
  startWorkActivity({ title: "Planner", spaceId: "space-1", target: { botId: "bot-1" } });
  await flush();
  expect(native.startWorkActivity).not.toHaveBeenCalled();
  expect(native.startLocalWorkActivity).toHaveBeenCalledWith("Planner", "space-1", "bot-1", null);
  expect(native.updateWorkActivity).toHaveBeenCalledWith(1, 0, [
    {
      status: "working",
      title: "Planner",
      line: "Reading",
      spaceId: "space-1",
      botId: "bot-1",
    },
  ]);
  expect(api.capture).toHaveBeenCalledWith("space-1");
  expect(rpc).toHaveBeenCalledWith(
    "threads/get",
    { botId: "bot-1" },
    { requestContext: { spaceId: "space-1" } },
  );
  expect(live.thread).toHaveBeenCalledWith(12, expect.any(AbortSignal), { spaceId: "space-1" });
});

it("follows a card row from another Space", async () => {
  rpc.mockImplementation(async (path: string) => {
    if (path === "notifications/followWorkActivity") return { following: false };
    if (path === "notifications/workActivity")
      return {
        count: 1,
        waiting: 0,
        rows: [
          {
            status: "working",
            title: "Planner",
            line: "Reading",
            spaceId: "space-2",
            botId: "bot-2",
          },
        ],
      };
    if (path === "threads/get") return { cursor: 4 };
    throw new Error(path);
  });
  startWorkActivity({ title: "Planner", spaceId: "space-1", target: { botId: "bot-1" } });
  await flush();
  expect(api.capture).toHaveBeenCalledWith("space-2");
  expect(rpc).toHaveBeenCalledWith(
    "threads/get",
    { botId: "bot-2" },
    { requestContext: { spaceId: "space-2" } },
  );
  expect(live.thread).toHaveBeenCalledWith(4, expect.any(AbortSignal), { spaceId: "space-2" });
});

it("does not let an older empty read end a newer local card", async () => {
  const empty = deferred<void>();
  let reads = 0;
  rpc.mockImplementation(async (path: string) => {
    if (path === "notifications/followWorkActivity") return { following: false };
    if (path === "notifications/workActivity") {
      reads += 1;
      if (reads === 1)
        return {
          count: 1,
          waiting: 0,
          rows: [
            {
              status: "working",
              title: "Planner",
              line: "Reading",
              spaceId: "space-1",
              botId: "bot-1",
            },
          ],
        };
      if (reads === 2) {
        await empty.promise;
        return { count: 0, waiting: 0, rows: [] };
      }
      return {
        count: 1,
        waiting: 0,
        rows: [
          {
            status: "working",
            title: "Planner",
            line: "Writing",
            spaceId: "space-1",
            botId: "bot-1",
          },
        ],
      };
    }
    if (path === "threads/get") return { cursor: 12 };
    throw new Error(path);
  });
  startWorkActivity({ title: "Planner", spaceId: "space-1", target: { botId: "bot-1" } });
  await flush();
  native.refreshWorkActivity.mockResolvedValue(true);
  native.endWorkActivity.mockClear();
  app.appState!("active");
  await flush();
  startWorkActivity({ title: "Planner", spaceId: "space-1", target: { botId: "bot-1" } });
  await flush();
  empty.resolve();
  await flush();
  expect(native.endWorkActivity).not.toHaveBeenCalled();
  expect(native.updateWorkActivity).toHaveBeenCalledWith(1, 0, [
    {
      status: "working",
      title: "Planner",
      line: "Writing",
      spaceId: "space-1",
      botId: "bot-1",
    },
  ]);
});

it("ends a local card once no bot is at work", async () => {
  rpc.mockImplementation(async (path: string) => {
    if (path === "notifications/followWorkActivity") return { following: false };
    if (path === "notifications/workActivity") return { count: 0, waiting: 0, rows: [] };
    throw new Error(path);
  });
  startWorkActivity({ title: "Planner", spaceId: "space-1", target: { botId: "bot-1" } });
  await flush();
  expect(native.startLocalWorkActivity).toHaveBeenCalledOnce();
  expect(native.endWorkActivity).toHaveBeenCalledOnce();
  expect(native.updateWorkActivity).not.toHaveBeenCalled();
});

it.each(["unsupported preflight", "offline"])("skips creating a card on %s", async (message) => {
  rpc.mockRejectedValueOnce(new Error(message));
  startWorkActivity({ title: "Planner", spaceId: "space-1", target: { botId: "bot-1" } });
  await flush();
  expect(native.startWorkActivity).not.toHaveBeenCalled();
  expect(native.startLocalWorkActivity).not.toHaveBeenCalled();
  expect(native.endWorkActivity).not.toHaveBeenCalled();
});

it("ignores preflight support from a previous session", async () => {
  const reply = deferred<{ following: boolean }>();
  rpc.mockReturnValueOnce(reply.promise);
  startWorkActivity({ title: "Planner", spaceId: "space-1", target: { botId: "bot-1" } });
  app.generation += 1;
  reply.resolve({ following: true });
  await flush();
  expect(native.startWorkActivity).not.toHaveBeenCalled();
});

it("ends the card only when the server says nothing would update it", async () => {
  rpc.mockResolvedValueOnce({ following: true });
  native.token!({ token: "ab", request: 1 });
  await flush();
  expect(rpc).toHaveBeenCalledWith("notifications/followWorkActivity", { token: "ab" });
  expect(native.endUnfollowedWorkActivity).not.toHaveBeenCalled();

  rpc.mockRejectedValueOnce(new Error("offline"));
  native.token!({ token: "ab", request: 1 });
  await flush();
  expect(native.endUnfollowedWorkActivity).not.toHaveBeenCalled();

  // A reply that lands after the account changed is ignored.
  const reply = deferred<{ following: boolean }>();
  rpc.mockReturnValueOnce(reply.promise);
  native.token!({ token: "ab", request: 1 });
  app.generation += 1;
  reply.resolve({ following: false });
  await flush();
  expect(native.endUnfollowedWorkActivity).not.toHaveBeenCalled();

  rpc.mockResolvedValueOnce({ following: false });
  native.token!({ token: "ab", request: 1 });
  await flush();
  expect(native.endUnfollowedWorkActivity).toHaveBeenCalledExactlyOnceWith(1);
  expect(native.endWorkActivity).not.toHaveBeenCalled();
});

it("leaves the card to the newest request when an older answer lands late", async () => {
  const older = deferred<{ following: boolean }>();
  const newer = deferred<{ following: boolean }>();
  rpc.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
  native.token!({ token: "ab", request: 1 });
  native.token!({ token: "ab", request: 2 });
  newer.resolve({ following: true });
  await flush();
  older.resolve({ following: false });
  await flush();
  // Only the native side knows every request, including those made in the background, so the
  // late answer names its own request and never ends the card outright.
  expect(native.endUnfollowedWorkActivity).toHaveBeenCalledExactlyOnceWith(1);
  expect(native.endWorkActivity).not.toHaveBeenCalled();
});

it("ends the card outright on an app build that sends no request number", async () => {
  rpc.mockResolvedValueOnce({ following: false });
  native.token!({ token: "ab" });
  await flush();
  expect(native.endWorkActivity).toHaveBeenCalledOnce();
  expect(native.endUnfollowedWorkActivity).not.toHaveBeenCalled();
});

it("hands the phone's token for starting cards to the server", async () => {
  rpc.mockResolvedValueOnce({ ok: true });
  native.startToken!({ token: "cd" });
  await flush();
  expect(rpc).toHaveBeenCalledWith("notifications/registerWorkActivityStarts", { token: "cd" });
  // A failed request is asked again on the next open.
  rpc.mockRejectedValueOnce(new Error("offline"));
  native.startToken!({ token: "cd" });
  await flush();
});

it("asks again on launch and whenever the app opens, and ends the card on sign-out", async () => {
  startWorkActivities();
  expect(native.refreshWorkActivity).toHaveBeenCalledOnce();
  native.refreshWorkActivity.mockClear();
  app.appState!("background");
  app.appState!("active");
  expect(native.refreshWorkActivity).toHaveBeenCalledOnce();

  native.refreshWorkActivity.mockClear();
  app.session!();
  await flush();
  expect(native.endWorkActivity).not.toHaveBeenCalled();
  // A new sign-in hands both tokens to its session.
  expect(native.refreshWorkActivity).toHaveBeenCalledOnce();
  app.token = "";
  // A change still landing, or a keychain read that failed, is not a sign-out.
  app.ready = 0;
  app.session!();
  app.ready = 1;
  app.readFails = true;
  app.session!();
  await flush();
  expect(native.endWorkActivity).not.toHaveBeenCalled();
  app.readFails = false;
  app.session!();
  await flush();
  expect(native.endWorkActivity).toHaveBeenCalledOnce();
});
