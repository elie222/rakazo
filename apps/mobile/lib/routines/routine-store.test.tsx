// @vitest-environment ctrl-dom
import type { Routine } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rpc } from "../api/api";
import { queryClient, rpcQuery } from "../query/query";
import {
  loadBotRoutines,
  saveBotRoutine,
  setRoutineActive,
  useBotRoutines,
  WebhookKeyForbiddenError,
} from "./routine-store";

vi.mock("../api/api", () => ({
  rpc: vi.fn(),
  currentApiBase: () => "https://api.example",
  selectedSpaceId: () => "space-a",
  captureApiRequestContext: async () => ({}),
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("expo-router", () => ({ useFocusEffect: () => {}, useIsFocused: () => true }));
vi.mock("../api/roster-signals", () => ({ useSpaceChanges: () => {} }));

const routine = { id: "routine-1", createdAt: "2026-10-01T00:00:00Z", scheduleDelayed: true };
const key = rpcQuery("routines/list", { botId: "bot-1" }).queryKey;
let root: Root;
let container: HTMLDivElement;

// Query notifies its observers on the next tick.
async function update(change: () => void) {
  await act(async () => {
    change();
    await flush();
  });
}

function Status() {
  const { routines } = useBotRoutines("bot-1");
  return createElement("span", null, routines?.[0]?.scheduleDelayed ? "delayed" : "on time");
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  root = createRoot(container);
  await act(async () => root.render(createElement(Status)));
});

afterEach(() => {
  act(() => root.unmount());
  queryClient.clear();
  vi.unstubAllGlobals();
});

it("hides a delay seen before a failed read until a read answers again", async () => {
  const now = Date.now();
  await update(() => queryClient.setQueryData(key, [routine as Routine], { updatedAt: now + 1 }));
  expect(container.textContent).toBe("delayed");
  await update(() =>
    queryClient
      .getQueryCache()
      .find({ queryKey: key })
      ?.setState({ error: new Error("offline"), errorUpdatedAt: now + 2, status: "error" }),
  );
  expect(container.textContent).toBe("on time");
  await update(() => queryClient.setQueryData(key, [routine as Routine], { updatedAt: now + 3 }));
  expect(container.textContent).toBe("delayed");
});

it("keeps a routine deleted while its update was saving out of the list", async () => {
  vi.mocked(rpc).mockResolvedValueOnce(routine as Routine);
  await update(() => queryClient.setQueryData(key, []));
  await saveBotRoutine("bot-1", { update: { routineId: "routine-1", name: "Renamed" } });
  expect(queryClient.getQueryData(key)).toEqual([]);
});

it("distinguishes webhook key forbidden from routine save forbidden", async () => {
  const create = {
    botId: "bot-1",
    name: "Inbound",
    prompt: "Handle event.",
    crons: [],
    timezone: "UTC",
    active: true,
    webhookEnabled: true,
  };
  vi.mocked(rpc).mockRejectedValueOnce(
    Object.assign(new Error("Only the bot's creator can set its webhook key."), {
      code: "FORBIDDEN",
    }),
  );
  await expect(saveBotRoutine("bot-1", { create }, { addsWebhook: true })).rejects.toBeInstanceOf(
    WebhookKeyForbiddenError,
  );

  const routineForbidden = Object.assign(
    new Error(
      "Only the bot's creator can add a webhook, GitHub, or email trigger to its routines.",
    ),
    { code: "FORBIDDEN" },
  );
  vi.mocked(rpc)
    .mockResolvedValueOnce({ path: "/api/webhooks/bot-1", webhookConfigured: true })
    .mockRejectedValueOnce(routineForbidden);
  const error = await saveBotRoutine("bot-1", { create }, { addsWebhook: true }).catch(
    (cause) => cause,
  );
  expect(error).toBe(routineForbidden);
  expect(error).not.toBeInstanceOf(WebhookKeyForbiddenError);
});

it("aborts the retry delay immediately when the query is cancelled", async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(rpc).mockClear();
    vi.mocked(rpc).mockRejectedValueOnce(new Error("transient failure"));
    const pending = loadBotRoutines("bot-1");
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(1));

    await queryClient.cancelQueries({ queryKey: key, exact: true });
    await pending;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(rpc).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("restores a delayed schedule when pausing fails", async () => {
  const row = { ...routine, active: true } as Routine;
  queryClient.setQueryData(key, [row]);
  const onError = vi.fn();
  vi.mocked(rpc).mockRejectedValueOnce(new Error("offline"));
  await update(() => setRoutineActive("bot-1", row, false, onError));
  expect(onError).toHaveBeenCalledOnce();
  expect(queryClient.getQueryData(key)).toEqual([row]);
});

it("replays a refresh interrupted by a failed toggle so other routines still appear", async () => {
  const row = { ...routine, active: true } as Routine;
  const other = { ...row, id: "routine-2" };
  queryClient.setQueryData(key, [row]);
  const read = deferred<Routine[]>();
  vi.mocked(rpc)
    .mockReturnValueOnce(read.promise)
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce([row, other]);

  const refresh = loadBotRoutines("bot-1", { fresh: true });
  await act(async () => {
    await flush();
  });
  await update(() => setRoutineActive("bot-1", row, false, vi.fn()));
  read.resolve([row, other]);
  await refresh;
  expect(queryClient.getQueryData(key)).toEqual([row, other]);
});
