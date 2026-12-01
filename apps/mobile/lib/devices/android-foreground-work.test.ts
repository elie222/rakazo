// @vitest-environment jsdom

import { ANDROID_DEVICE_AUTHORIZATION_HEADER } from "@rakazo/contracts/android-device-enrollment";
import { deferred, flush } from "@rakazo/core/test-async";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { subscribeRosterOpened, useLiveStream } from "../api/roster-signals";
import { pairThisAndroid } from "./android-device-settings";
import {
  currentAndroidForegroundWork,
  watchAndroidForegroundWork,
} from "./android-foreground-work";

const f = vi.hoisted(() => {
  const change = () => {
    const listeners = new Set<() => void>();
    return {
      subscribe(fn: () => void) {
        listeners.add(fn);
        return () => {
          listeners.delete(fn);
        };
      },
      send() {
        for (const fn of [...listeners]) fn();
      },
    };
  };
  return {
    app: change(),
    session: change(),
    server: change(),
    space: change(),
    state: "active",
    base: "https://android.example.test",
    generation: 1,
    selection: "view-space",
    storage: new Map<string, string>(),
    native: vi.fn<typeof fetch>(),
    report: vi.fn<(error: Error, operation: string) => void>(),
    caps: vi.fn(async () => ({ androidDeviceEnrollment: true })),
  };
});
vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return f.state;
    },
    addEventListener: (_event: string, fn: () => void) => ({ remove: f.app.subscribe(fn) }),
  },
  Platform: { OS: "android" },
}));
vi.mock("expo/fetch", () => ({ fetch: f.native }));
vi.mock("../platform/monitoring", () => ({ reportMobileError: f.report }));
vi.mock("expo-secure-store", () => ({
  getItemAsync: async (key: string) => f.storage.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    f.storage.set(key, value);
  },
}));
vi.mock("../auth/api-auth", () => ({ passwordResetCapabilities: f.caps }));
vi.mock("../api/session", () => ({
  currentSessionGeneration: () => f.generation,
  currentReadySessionGeneration: () => f.generation,
  subscribeSessionGeneration: f.session.subscribe,
}));
vi.mock("../api/api", () => ({
  currentApiBase: () => f.base,
  selectedSpaceId: () => f.selection,
  captureApiRequestContext: async (space: string | null = f.selection) => ({
    apiBase: f.base,
    sessionGeneration: f.generation,
    headers: {
      authorization: `Bearer account-${f.generation}`,
      ...(space && { "x-rakazo-space-id": space }),
    },
  }),
  MAX_MOBILE_AUTH_RESPONSE_BYTES: 4096,
  MAX_MOBILE_RPC_RESPONSE_BYTES: 8192,
  subscribeApiBase: f.server.subscribe,
  subscribeSpaceSelection: f.space.subscribe,
  noteServerReachable: vi.fn(),
  httpError: (message: string, response: Response) =>
    Object.assign(new Error(message), { status: response.status }),
}));
vi.mock("../bots/logo-avatar-activity", () => ({}));
vi.mock("../computers/computer-updates", () => ({ computerUpdates: {} }));
vi.mock("../notifications/watch-chat", () => ({ invalidateWatchChat: vi.fn() }));
vi.mock("../query/query", () => ({ refreshRpcQueries: vi.fn() }));
vi.mock("../spaces/organizations", () => ({ refreshOrganizationReads: vi.fn() }));

const streams: { wire: ReadableStreamDefaultController<Uint8Array>; init: RequestInit }[] = [];
const reads: RequestInit[] = [];
const pending = vi.fn<() => Promise<Response>>();
const scope = () => String(f.generation).repeat(64);
const id = () => `phone-${f.generation}`;
const proof = () => (f.generation === 1 ? "a" : "b").repeat(64);
const intent = "00000000-0000-4000-8000-000000000001";
const ref = (name: string, deadline = Date.now() + 60_000) => ({
  invocationId: name,
  runId: "run",
  spaceId: "original-request-space",
  deadline: new Date(deadline).toISOString(),
});
const stored = () => ({
  pairingKey: intent,
  binding: { deviceId: id(), token: proof() },
});
let stop: (() => void) | undefined;

beforeEach(() => {
  f.generation = 1;
  f.state = "active";
  f.storage.clear();
  streams.length = 0;
  reads.length = 0;
  pending.mockReset();
  f.report.mockClear();
  f.caps.mockReset().mockResolvedValue({ androidDeviceEnrollment: true });
  pending.mockImplementation(async () => Response.json({ pending: ref(id()) }));
  f.native.mockReset().mockImplementation(async (input, init = {}) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/availability"))
      return Response.json({ available: true, storageScope: scope() });
    if (path.endsWith("/enroll")) return Response.json({ deviceId: id(), token: proof() });
    if (path === "/rpc/notifications/subscribe") {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(wire) {
            streams.push({ wire, init });
          },
        }),
      );
    }
    if (path.endsWith(`/${id()}/pending`)) {
      reads.push(init);
      return pending();
    }
    throw new Error(`Unexpected request ${path}`);
  });
  vi.stubGlobal("expo", { uuidv5: () => "host", uuidv4: () => intent });
});
afterEach(() => {
  stop?.();
  stop = undefined;
  vi.unstubAllGlobals();
});

function savePairing() {
  f.storage.set(`rakazo.android_device.host.${scope()}`, JSON.stringify(stored()));
}
function send(index: number, line: string) {
  streams[index]!.wire.enqueue(new TextEncoder().encode(`data: ${line}\n\n`));
}

it("uses the registered phone's proof on one app-level subscription, catches up and accepts only bare hints", async () => {
  savePairing();
  const first = deferred<Response>();
  pending.mockReturnValueOnce(first.promise);
  stop = watchAndroidForegroundWork();
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  expect(streams).toHaveLength(1);
  for (const request of [streams[0]!.init, reads[0]!]) {
    expect(new Headers(request.headers).get(ANDROID_DEVICE_AUTHORIZATION_HEADER)).toBe(
      `Bearer ${proof()}`,
    );
    expect(new Headers(request.headers).get("authorization")).toBe("Bearer account-1");
    expect(new Headers(request.headers).get("x-rakazo-space-id")).toBe("view-space");
    expect(request).toMatchObject({ redirect: "error", credentials: "omit" });
  }
  send(0, '{"json":{"type":"androidWork","payload":{}}}');
  send(0, '{"json":{"type":"androidWork","type":"androidWork"}}');
  send(0, '{"json":{"type":"nativeCalendar"}}');
  await flush();
  first.resolve(Response.json({ pending: ref("first") }));
  await vi.waitFor(() => expect(currentAndroidForegroundWork()?.invocationId).toBe("first"));
  expect(reads).toHaveLength(1);
  // Exact oRPC Fetch RPCHandler encoding for a procedure yielding one bare Android notice.
  streams[0]!.wire.enqueue(
    new TextEncoder().encode(
      ': \n\nevent: message\ndata: {"json":{"type":"androidWork"}}\n\nevent: done\ndata: {}\n\n',
    ),
  );
  await vi.waitFor(() => expect(currentAndroidForegroundWork()?.invocationId).toBe("phone-1"));
  expect(currentAndroidForegroundWork()?.spaceId).toBe("original-request-space");
  expect(streams).toHaveLength(1);
  streams[0]!.wire.enqueue(
    new TextEncoder().encode(
      ': comment\nid: event-sequence\nevent: message\ndata: {"json": {\ndata: "type": "androidWork"}}\n\n',
    ),
  );
  await vi.waitFor(() => expect(reads).toHaveLength(3));
  streams[0]!.wire.close();
  await vi.waitFor(() => expect(currentAndroidForegroundWork()).toBeNull());
  await vi.waitFor(() => expect(reads).toHaveLength(4), { timeout: 5000 });
  expect(streams).toHaveLength(2);
});

it("aborts account A before account B rebinds in the same selected Space and drops late, denied and expired reads", async () => {
  savePairing();
  const old = deferred<Response>();
  pending.mockReturnValueOnce(old.promise);
  stop = watchAndroidForegroundWork();
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  f.generation++;
  savePairing();
  f.session.send();
  expect(reads[0]!.signal?.aborted).toBe(true);
  await vi.waitFor(() => expect(currentAndroidForegroundWork()?.invocationId).toBe("phone-2"));
  old.resolve(Response.json({ pending: ref("stale") }));
  await flush();
  expect(currentAndroidForegroundWork()?.invocationId).toBe("phone-2");
  expect(new Headers(reads[1]!.headers).get(ANDROID_DEVICE_AUTHORIZATION_HEADER)).toBe(
    `Bearer ${proof()}`,
  );
  pending.mockResolvedValueOnce(new Response(null, { status: 403 }));
  send(1, '{"json":{"type":"androidWork"}}');
  await vi.waitFor(() => expect(reads).toHaveLength(3));
  expect(currentAndroidForegroundWork()).toBeNull();
  pending.mockResolvedValueOnce(Response.json({ pending: ref("expired", Date.now() - 1000) }));
  send(1, '{"json":{"type":"androidWork"}}');
  await vi.waitFor(() => expect(reads).toHaveLength(4));
  expect(currentAndroidForegroundWork()).toBeNull();
  // A pending 403 before the Grant must leave the paired subscription usable after approval.
  send(1, '{"json":{"type":"androidWork"}}');
  await vi.waitFor(() => expect(currentAndroidForegroundWork()?.invocationId).toBe("phone-2"));
  expect(streams).toHaveLength(2);
  f.state = "background";
  f.app.send();
  expect(streams[1]!.init.signal?.aborted).toBe(true);
  f.state = "active";
  f.app.send();
  await vi.waitFor(() => expect(currentAndroidForegroundWork()?.invocationId).toBe("phone-2"));
});

it("reports one sanitized failure until a pending read succeeds", async () => {
  savePairing();
  pending.mockResolvedValueOnce(new Response(null, { status: 500 }));
  stop = watchAndroidForegroundWork();
  await vi.waitFor(() => expect(f.report).toHaveBeenCalledOnce());
  expect(f.report).toHaveBeenCalledWith(
    new Error("Android pending work read failed (HTTP 500)"),
    "rpc.transport",
  );
  expect(currentAndroidForegroundWork()).toBeNull();

  pending.mockResolvedValueOnce(new Response(null, { status: 500 }));
  send(0, '{"json":{"type":"androidWork"}}');
  await vi.waitFor(() => expect(pending).toHaveBeenCalledTimes(2));
  await flush();
  expect(f.report).toHaveBeenCalledOnce();
  send(0, '{"json":{"type":"androidWork"}}');
  await vi.waitFor(() => expect(currentAndroidForegroundWork()?.invocationId).toBe(id()));

  pending.mockResolvedValueOnce(new Response("private response contents"));
  send(0, '{"json":{"type":"androidWork"}}');
  await vi.waitFor(() => expect(f.report).toHaveBeenCalledTimes(2));
  const [failure, operation] = f.report.mock.calls[1]!;
  expect([failure.message, failure.cause, operation]).toEqual([
    "Android pending work read failed",
    undefined,
    "rpc.transport",
  ]);
  expect(currentAndroidForegroundWork()).toBeNull();
});

it("keeps denied, unavailable and abandoned reads out of monitoring", async () => {
  savePairing();
  pending.mockResolvedValueOnce(new Response(null, { status: 401 }));
  stop = watchAndroidForegroundWork();
  await vi.waitFor(() => expect(pending).toHaveBeenCalledOnce());
  for (const status of [403, 404]) {
    const count = pending.mock.calls.length;
    pending.mockResolvedValueOnce(new Response(null, { status }));
    send(0, '{"json":{"type":"androidWork"}}');
    await vi.waitFor(() => expect(pending).toHaveBeenCalledTimes(count + 1));
  }
  pending.mockRejectedValueOnce(new TypeError("Network request failed"));
  send(0, '{"json":{"type":"androidWork"}}');
  await vi.waitFor(() => expect(pending).toHaveBeenCalledTimes(4));
  const late = deferred<Response>();
  pending.mockReturnValueOnce(late.promise);
  send(0, '{"json":{"type":"androidWork"}}');
  await vi.waitFor(() => expect(pending).toHaveBeenCalledTimes(5));
  f.state = "background";
  f.app.send();
  late.reject(new Error("private request URL"));
  await flush();
  expect(f.report).not.toHaveBeenCalled();
});

it("keeps the lane off for an older server, then picks up initial pairing without restarting the app", async () => {
  f.caps.mockResolvedValueOnce({ androidDeviceEnrollment: false });
  stop = watchAndroidForegroundWork();
  await vi.waitFor(() => expect(f.caps).toHaveBeenCalledOnce());
  expect(f.native).not.toHaveBeenCalled();
  f.app.send();
  await vi.waitFor(() => expect(f.native).toHaveBeenCalledOnce());
  expect(streams).toHaveLength(0);
  await pairThisAndroid(
    { apiBase: f.base, sessionGeneration: 1, storageScope: scope() },
    "Test phone",
  );
  await vi.waitFor(() => expect(currentAndroidForegroundWork()?.invocationId).toBe("phone-1"));
  expect(streams).toHaveLength(1);
});

it.each([401, 403])(
  "restores ordinary notifications after a paired subscription returns %i and accepts a new proof",
  async (status) => {
    savePairing();
    const serve = f.native.getMockImplementation()!;
    const ordinary = vi.fn(serve);
    vi.stubGlobal("fetch", ordinary);
    const oldProof = `Bearer ${proof()}`;
    const replacement = "c".repeat(64);
    const refused = vi.fn();
    f.native.mockImplementation(async (url, init = {}) => {
      if (String(url).endsWith("/enroll"))
        return Response.json({ deviceId: id(), token: replacement });
      if (
        String(url).endsWith("/notifications/subscribe") &&
        new Headers(init.headers).get(ANDROID_DEVICE_AUTHORIZATION_HEADER) === oldProof
      ) {
        refused();
        return new Response(null, { status });
      }
      return serve(url, init);
    });
    const opened = vi.fn();
    const unsubscribe = subscribeRosterOpened(opened);
    try {
      stop = watchAndroidForegroundWork();
      await vi.waitFor(() => expect(streams).toHaveLength(1));
      const headers = new Headers(streams[0]!.init.headers);
      expect(headers.get("authorization")).toBe("Bearer account-1");
      expect(headers.has(ANDROID_DEVICE_AUTHORIZATION_HEADER)).toBe(false);
      send(0, '{"json":{"type":"androidWork"}}');
      send(0, '{"json":{"type":"roster"}}');
      await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
      expect(reads).toHaveLength(0);
      expect(JSON.parse(f.storage.get(`rakazo.android_device.host.${scope()}`)!)).toEqual(stored());

      streams[0]!.wire.close();
      await vi.waitFor(() => expect(ordinary).toHaveBeenCalledTimes(2), { timeout: 5000 });
      expect(refused).toHaveBeenCalledOnce();
      expect(new Headers(streams[1]!.init.headers).has(ANDROID_DEVICE_AUTHORIZATION_HEADER)).toBe(
        false,
      );
      await pairThisAndroid(
        { apiBase: f.base, sessionGeneration: 1, storageScope: scope() },
        "Replacement phone",
        id(),
      );
      await vi.waitFor(() => expect(currentAndroidForegroundWork()?.invocationId).toBe(id()));
      expect(new Headers(streams[2]!.init.headers).get(ANDROID_DEVICE_AUTHORIZATION_HEADER)).toBe(
        `Bearer ${replacement}`,
      );
    } finally {
      unsubscribe();
    }
  },
);

it("waits for a new identity when the ordinary subscription also refuses the account", async () => {
  vi.useFakeTimers();
  savePairing();
  const serve = f.native.getMockImplementation()!;
  const refused = vi.fn();
  f.native.mockImplementation(async (url, init) => {
    if (String(url).endsWith("/notifications/subscribe") && f.generation === 1) {
      refused();
      return new Response(null, { status: 403 });
    }
    return serve(url, init);
  });
  const ordinary = vi.fn(async () => new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", ordinary);
  try {
    stop = watchAndroidForegroundWork();
    await vi.waitFor(() => expect(ordinary).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refused).toHaveBeenCalledOnce();
    expect(ordinary).toHaveBeenCalledOnce();
    f.generation++;
    savePairing();
    f.session.send();
    await vi.waitFor(() => expect(currentAndroidForegroundWork()?.invocationId).toBe("phone-2"));
    expect(new Headers(streams[0]!.init.headers).get("authorization")).toBe("Bearer account-2");
  } finally {
    vi.useRealTimers();
  }
});

it("recovers failed pairing discovery on the ordinary connection and shares it with a screen holder", async () => {
  savePairing();
  const discovery = deferred<Response>();
  f.native.mockReturnValueOnce(discovery.promise);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const ordinary: { wire: ReadableStreamDefaultController<Uint8Array>; init: RequestInit }[] = [];
  const ordinaryFetch = vi.fn<typeof fetch>(
    async (_input, init = {}) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(wire) {
            ordinary.push({ wire, init });
          },
        }),
      ),
  );
  vi.stubGlobal("fetch", ordinaryFetch);
  function Screen() {
    useLiveStream(true);
    return null;
  }
  const view = createRoot(document.createElement("div"));
  try {
    stop = watchAndroidForegroundWork();
    await act(async () => view.render(createElement(Screen)));
    await vi.waitFor(() => expect(ordinary).toHaveLength(1));
    expect(new Headers(ordinary[0]!.init.headers).has(ANDROID_DEVICE_AUTHORIZATION_HEADER)).toBe(
      false,
    );
    discovery.resolve(new Response(null, { status: 503 }));
    await flush();
    expect(ordinary[0]!.init.signal?.aborted).toBe(false);
    ordinary[0]!.wire.enqueue(new TextEncoder().encode('data: {"json":{"type":"roster"}}\n\n'));
    await vi.waitFor(() => expect(currentAndroidForegroundWork()?.invocationId).toBe("phone-1"));
    expect(ordinary[0]!.init.signal?.aborted).toBe(true);
    expect(ordinaryFetch).toHaveBeenCalledOnce();
    expect(streams).toHaveLength(1);
    await act(async () => view.render(null));
    expect(streams[0]!.init.signal?.aborted).toBe(false);
  } finally {
    await act(async () => view.unmount());
  }
});
