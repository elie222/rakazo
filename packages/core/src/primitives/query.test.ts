import type { DataTag, QueryKey } from "@tanstack/query-core";
import { isCancelledError, QueryClient, QueryObserver } from "@tanstack/query-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "./async.test-support.js";
import { applySaveWrites, fetchFresh, notificationResumeCursor, writeSaved } from "./query.js";

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function key(name: string) {
  return [name] as unknown as DataTag<QueryKey, string, Error>;
}

beforeEach(() => {
  client.clear();
});

it.each([true, false])(
  "replays signals until an observed refresh succeeds (enabled %s)",
  async (enabled) => {
    const queryKey = key("models/list");
    let read = deferred<string>();
    client.setQueryData(queryKey, "old");
    const observer = new QueryObserver(client, {
      queryKey,
      enabled,
      staleTime: Infinity,
      queryFn: () => read.promise,
    });
    const stop = observer.subscribe(() => {});
    const refresh = observer.refetch();
    expect(notificationResumeCursor(client, "checkpoint")).toBe("");
    read.reject(new Error("offline"));
    await refresh;
    expect(notificationResumeCursor(client, "checkpoint")).toBe("");
    stop();
    expect(notificationResumeCursor(client, "checkpoint")).toBe("checkpoint");
    read = deferred<string>();
    const stopAgain = observer.subscribe(() => {});
    const recovery = observer.refetch({ cancelRefetch: false });
    read.resolve("new");
    await recovery;
    expect(notificationResumeCursor(client, "checkpoint")).toBe("checkpoint");
    stopAgain();
  },
);

describe("saves", () => {
  it("are not overwritten by a read that started before them", async () => {
    const older = deferred<string>();
    const queryKey = key("voice/status");
    const queryFn = vi.fn(() => older.promise);
    void client.fetchQuery({ queryKey, queryFn }).catch(() => undefined);
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(1));

    await writeSaved(client, queryKey, () => "saved");
    older.resolve("before save");
    await older.promise;
    await Promise.resolve();
    expect(client.getQueryData(queryKey)).toBe("saved");
  });

  it("refresh with a request sent after the change, while opening reuses one in flight", async () => {
    const older = deferred<string>();
    const queryKey = key("models/credentials");
    const queryFn = vi
      .fn<() => Promise<string>>()
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce("after change");
    const read = { queryKey, queryFn };
    const opening = fetchFresh(client, read, { reuse: true });
    const sharing = fetchFresh(client, read, { reuse: true });
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(1));

    const fresh = await fetchFresh(client, read);
    older.resolve("before change");
    expect(fresh).toBe("after change");
    expect(queryFn).toHaveBeenCalledTimes(2);
    await Promise.allSettled([opening, sharing]);
    expect(client.getQueryData(queryKey)).toBe("after change");
  });

  it("gives a refresh cancelled by a newer one that newer answer instead of failing", async () => {
    const queryKey = key("fresh-race-test");
    const answers = ["first", "second"];
    const resolvers: Array<() => void> = [];
    const queryFn = vi.fn(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise<string>((resolve, reject) => {
          const answer = answers.shift() ?? "later";
          signal.addEventListener("abort", () => reject(signal.reason));
          resolvers.push(() => resolve(answer));
        }),
    );
    const saveRefresh = fetchFresh(client, { queryKey, queryFn });
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(1));
    // A live event refreshes the same list while the save's refresh is still out.
    const eventRefresh = fetchFresh(client, { queryKey, queryFn });
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2));
    resolvers[1]?.();
    await expect(saveRefresh).resolves.toBe("second");
    await expect(eventRefresh).resolves.toBe("second");
  });

  it("isolates in-flight refresh tracking per QueryClient", async () => {
    const clientA = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const clientB = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const queryKey = key("client-isolation-test");
    const bResult = deferred<string>();
    const fnA = vi.fn(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
    );
    const fnB = vi.fn(() => bResult.promise);

    const refreshA = fetchFresh(clientA, { queryKey, queryFn: fnA });
    await vi.waitFor(() => expect(fnA).toHaveBeenCalledTimes(1));

    const refreshB = fetchFresh(clientB, { queryKey, queryFn: fnB });
    await vi.waitFor(() => expect(fnB).toHaveBeenCalledTimes(1));

    await clientA.cancelQueries({ queryKey, exact: true });
    bResult.resolve("from-client-b");

    const errorA = await refreshA.catch((caught: unknown) => caught);
    expect(isCancelledError(errorA)).toBe(true);
    await expect(refreshB).resolves.toBe("from-client-b");
  });

  it("applySaveWrites cancels older reads and waits for unawaited set calls", async () => {
    const older = deferred<string>();
    const keyA = key("save-a");
    const keyB = key("save-b");
    const queryFn = vi.fn(() => older.promise);
    void client.fetchQuery({ queryKey: keyA, queryFn }).catch(() => undefined);
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(1));

    await applySaveWrites(
      client,
      (saved, input, set) => {
        void set(keyA, () => saved);
        void set(keyB, () => input);
      },
      "saved-a",
      "input-b",
    );
    older.resolve("stale-a");
    await older.promise;
    await Promise.resolve();
    expect(client.getQueryData(keyA)).toBe("saved-a");
    expect(client.getQueryData(keyB)).toBe("input-b");
  });
});
