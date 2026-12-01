// @vitest-environment jsdom

import { appContract } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { setSelectedSpace } from "../api/api";
import { jsonResponse, mockSecureStore } from "../api/api-test-helpers";
import { bindAndroidWorkStream } from "../api/roster-signals";
import { clearSessionToken, saveSessionToken } from "../api/session";
import { prepareDeviceCalendar } from "./device-calendar";
import { useDeviceCalendar } from "./use-device-calendar";

const deviceKey = "00000000-0000-4000-8000-000000000001";
const watchChat = vi.hoisted(() => ({ invalidateWatchChat: vi.fn() }));
vi.mock("../notifications/watch-chat", () => watchChat);
vi.mock("../computers/computer-updates", () => ({ computerUpdates: { signalled: vi.fn() } }));
vi.mock("../spaces/organizations", () => ({ refreshOrganizationReads: vi.fn() }));
vi.mock("../query/query", () => ({ refreshRpcQueries: vi.fn() }));
vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));
vi.mock("../notifications/live-notifications", () => ({
  resumeLiveNotifications: vi.fn(),
  stopLiveNotifications: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../api/network-cache", () => ({ clearNetworkCache: vi.fn() }));
vi.mock("../settings/ai-consent", () => ({ promptAiConsent: vi.fn() }));
vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
}));
vi.mock("./device-calendar-key", () => ({ nativeCalendarDeviceKey: () => deviceKey }));
vi.mock("./device-calendar", () => ({
  prepareDeviceCalendar: vi.fn().mockResolvedValue({ status: "cancelled" }),
  validateDeviceCalendarResult: vi.fn(),
}));

function Calendar() {
  useDeviceCalendar("fixture-bot", true);
  return null;
}

function signalFrame(kind: "runs" | "nativeCalendar") {
  return new TextEncoder().encode(
    `event: message\ndata: ${JSON.stringify({ json: { type: kind } })}\n\n`,
  );
}

it("only a current Space's calendar wake triggers the read after a notification stream reconnects", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockSecureStore(new Map([["rakazo.session_token", "synthetic-session"]]));
  setSelectedSpace("old-space");
  const lateResponse = deferred<Response>();
  const cancelOldBody = vi.fn();
  const oldBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(signalFrame("nativeCalendar"));
    },
    cancel: cancelOldBody,
  });
  const oldResponse = new Response(oldBody, { headers: { "content-type": "text/event-stream" } });
  const current = new TransformStream<Uint8Array>();
  const writer = current.writable.getWriter();
  const subscriptions: Array<{ space: string | null; signal?: AbortSignal | null }> = [];
  const pendingReads: Array<{ space: string | null; session: string | null; body: unknown }> = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const endpoint = new URL(String(input)).pathname;
    const headers = new Headers(init?.headers);
    const space = headers.get("x-rakazo-space-id");
    switch (endpoint) {
      case "/rpc/notifications/subscribe":
        subscriptions.push({ space, signal: init?.signal });
        return space === "old-space"
          ? lateResponse.promise
          : new Response(current.readable, { headers: { "content-type": "text/event-stream" } });
      case "/rpc/threads/nativeCalendarPending":
        pendingReads.push({
          space,
          session: headers.get("authorization"),
          body: JSON.parse(String(init?.body)),
        });
        return jsonResponse({ json: [] });
      default:
        throw new Error(`Unexpected fixture endpoint: ${endpoint}`);
    }
  });
  vi.stubGlobal("fetch", fetch);
  const root = createRoot(document.createElement("div"));
  const read = {
    session: "Bearer synthetic-session",
    body: { json: { botId: "fixture-bot", deviceKey } },
  };
  try {
    await act(async () => root.render(<Calendar />));
    await vi.waitFor(() => expect(subscriptions).toHaveLength(1));
    await vi.waitFor(() => expect(pendingReads).toEqual([{ space: "old-space", ...read }]));

    await act(async () => setSelectedSpace("new-space"));
    expect(subscriptions[0]).toMatchObject({ space: "old-space", signal: { aborted: true } });
    await act(async () => {
      lateResponse.resolve(oldResponse);
    });
    await vi.waitFor(() =>
      expect(subscriptions.map(({ space }) => space)).toEqual(["old-space", "new-space"]),
    );
    expect(cancelOldBody).toHaveBeenCalledOnce();
    expect(pendingReads).toHaveLength(1);

    await act(async () => writer.write(signalFrame("runs")));
    await vi.waitFor(() => expect(watchChat.invalidateWatchChat).toHaveBeenCalledOnce());
    expect(pendingReads).toHaveLength(1);

    await act(async () => writer.write(signalFrame("nativeCalendar")));
    await vi.waitFor(() =>
      expect(pendingReads).toEqual([
        { space: "old-space", ...read },
        { space: "new-space", ...read },
      ]),
    );
    expect(fetch).toHaveBeenCalledTimes(4);
  } finally {
    await act(async () => root.unmount());
    lateResponse.resolve(oldResponse);
    writer.releaseLock();
    setSelectedSpace("");
    vi.unstubAllGlobals();
  }
});

it("discards a pending device operation when the account changes in the same Space", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockSecureStore(new Map());
  await saveSessionToken("account-a");
  setSelectedSpace("shared-space");

  const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  const oldPending = deferred<Response>();
  const reads: Array<{ bearer: string; space: string | null; body: unknown }> = [];
  const unexpected: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const path = new URL(String(input)).pathname;
      const headers = new Headers(init?.headers);
      const bearer = headers.get("authorization") ?? "";
      if (path === "/rpc/notifications/subscribe") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              streams.set(bearer, controller);
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (path === "/rpc/threads/nativeCalendarPending") {
        reads.push({
          bearer,
          space: headers.get("x-rakazo-space-id"),
          body: JSON.parse(String(init?.body)),
        });
        return reads.length === 2 ? oldPending.promise : jsonResponse({ json: [] });
      }
      unexpected.push(path);
      throw new Error(`Unexpected fixture endpoint: ${path}`);
    }),
  );

  const root = createRoot(document.createElement("div"));
  const pendingRead = (bearer: string) => ({
    bearer,
    space: "shared-space",
    body: { json: { botId: "fixture-bot", deviceKey } },
  });
  const accountA = "Bearer account-a";
  const accountB = "Bearer account-b";
  try {
    await act(async () => root.render(<Calendar />));
    await vi.waitFor(() => expect(reads).toEqual([pendingRead(accountA)]));
    await act(async () => streams.get(accountA)!.enqueue(signalFrame("nativeCalendar")));
    await vi.waitFor(() => expect(reads).toHaveLength(2));

    await act(async () => saveSessionToken("account-b"));
    await vi.waitFor(() => expect(streams.has(accountB)).toBe(true));
    await act(async () => streams.get(accountB)!.enqueue(signalFrame("nativeCalendar")));
    await act(async () =>
      oldPending.resolve(
        jsonResponse({
          json: [
            {
              id: "old-request",
              runId: "old-run",
              threadId: "old-thread",
              remainingMs: 60_000,
              operation: { action: "list_calendars", input: { source: "device" } },
            },
          ],
        }),
      ),
    );

    // The new account's queued wake drains only after the old pending read finishes.
    await vi.waitFor(() =>
      expect(reads).toEqual([pendingRead(accountA), pendingRead(accountA), pendingRead(accountB)]),
    );
    expect(prepareDeviceCalendar).not.toHaveBeenCalled();
    expect(unexpected).toEqual([]);
  } finally {
    oldPending.resolve(jsonResponse({ json: [] }));
    await act(async () => root.unmount());
    await clearSessionToken();
    setSelectedSpace("");
    vi.unstubAllGlobals();
  }
});

it("keeps the old calendar subscription alive through an unsupported frame with an Android observer", async () => {
  async function* oldServerMessages() {
    yield {
      type: "alert",
      alert: {
        kind: "completion",
        title: "Fixture",
        body: "",
        spaceId: "fixture-space",
        botId: "fixture-bot",
        threadId: "fixture-thread",
      },
    };
    yield { type: "runs" };
    yield { type: "nativeCalendar" };
  }
  const schema = appContract.notifications.subscribe["~orpc"].outputSchema;
  if (!schema) throw new Error("Missing notification stream output schema");
  const legacy = await schema["~standard"].validate(oldServerMessages());
  if (legacy.issues) throw new Error("Expected a legacy notification iterator");
  const encode = (notice: unknown) =>
    new TextEncoder().encode(`event: message\ndata: ${JSON.stringify({ json: notice })}\n\n`);
  const cancel = vi.fn();
  let wire!: ReadableStreamDefaultController<Uint8Array>;
  const subscribe = vi.fn(
    (_init?: RequestInit) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            wire = controller;
          },
          cancel,
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const pending = vi.fn(() => jsonResponse({ json: [] }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockSecureStore(new Map([["rakazo.session_token", "fixture-session"]]));
  setSelectedSpace("fixture-space");
  watchChat.invalidateWatchChat.mockClear();
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (url, init) => {
      switch (new URL(String(url)).pathname) {
        case "/rpc/notifications/subscribe":
          return subscribe(init);
        case "/rpc/threads/nativeCalendarPending":
          return pending();
        default:
          throw new Error("Unexpected fixture endpoint");
      }
    }),
  );
  const wake = vi.fn();
  const stop = bindAndroidWorkStream(() => ({
    fetch: (url, init) => fetch(url, init),
    refresh: wake,
  }));
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Calendar />));
    await vi.waitFor(() => expect(subscribe).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(pending).toHaveBeenCalledOnce());
    const request = subscribe.mock.calls[0]?.[0];
    expect(request).toMatchObject({ method: "POST", body: JSON.stringify({ json: {} }) });
    expect(new Headers(request?.headers).get("accept")).toBe("text/event-stream");
    // Wire fault injection. All subsequent messages pass the old server's output contract.
    await act(async () => wire.enqueue(encode({ type: "fixture-unknown-kind" })));
    for await (const notice of legacy.value) {
      await act(async () => wire.enqueue(encode(notice)));
      if (notice.type === "runs") {
        await vi.waitFor(() => expect(watchChat.invalidateWatchChat).toHaveBeenCalledOnce());
        expect(pending).toHaveBeenCalledOnce();
      }
    }
    await vi.waitFor(() => expect(pending).toHaveBeenCalledTimes(2));
    expect(wake).not.toHaveBeenCalled();
    expect(subscribe).toHaveBeenCalledOnce();
    expect(request?.signal?.aborted).toBe(false);
    expect(cancel).not.toHaveBeenCalled();
  } finally {
    stop();
    await act(async () => root.unmount());
    setSelectedSpace("");
    vi.unstubAllGlobals();
  }
});
