import { t } from "@lingui/core/macro";
import type { RpcInput, RpcOutput, RpcPath } from "@rakazo/contracts";
import {
  isServerUnreachable,
  refreshQueriesAfterInFlight,
  refreshQueriesAfterSignal,
} from "@rakazo/core";
import type { DataTag, Query, QueryFilters, QueryFunction, QueryKey } from "@tanstack/react-query";
import { QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiRequestContext, RpcArgs } from "../api/api";
import {
  captureApiRequestContext,
  currentApiBase,
  isServerReachable,
  rpc,
  selectedSpaceId,
  subscribeServerReachable,
} from "../api/api";
import { currentSessionGeneration } from "../api/session";
import type { RpcReadMeta } from "./saved-reads";
import type { SettingsTarget } from "./settings-target";

/**
 * Screens paint what they last saw and refresh it in the background, so reopening a settings
 * screen does not wait on the network again. The reads `saved-reads.ts` lists also keep their
 * last answer on disk, so a cold launch paints it too; the rest stay in memory. A form's read
 * (`formRead`) carries no read meta, so it is never seeded from disk.
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      gcTime: 30 * 60_000,
      // Screens refresh when they gain focus, and rpc already bounds each request.
      refetchOnWindowFocus: false,
      retry: false,
    },
  },
});

/**
 * The server and signed-in session a read belongs to. A session change (sign-in, sign-out,
 * server switch) also clears the cache, so data never crosses an auth boundary.
 */
function sessionScope(): string[] {
  return [`server:${currentApiBase()}`, `session:${currentSessionGeneration()}`];
}

function spaceScope(spaceId?: string): string[] {
  return [...sessionScope(), `space:${spaceId ?? selectedSpaceId() ?? ""}`];
}

/** Refuses to continue a read once its server, session or Space is no longer the current one. */
export function assertSpaceScope(queryKey: QueryKey): void {
  if (spaceScope().some((part, index) => queryKey[index] !== part))
    throw new Error(t`Something went wrong. Try again.`);
}

/**
 * The scope of a pinned request, read from what the request itself carries: the server it goes
 * to, the session it presents and the Space it names.
 */
function requestScope(context: ApiRequestContext, account: boolean): string {
  const session = [`server:${context.apiBase}`, `session:${context.sessionGeneration}`];
  const space = `space:${context.headers["x-rakazo-space-id"] ?? ""}`;
  return (account ? session : [...session, space]).join("\n");
}

/** Attaches TanStack Query's phantom data type to a composite query key. */
export function taggedQueryKey<T>(key: QueryKey): DataTag<QueryKey, T, Error> {
  return key as unknown as DataTag<QueryKey, T, Error>;
}

function scopedRpcQuery<P extends RpcPath>(
  scopeKey: () => string[],
  proc: P,
  input: RpcInput<P> | undefined,
  space: RpcReadMeta["space"],
  spaceId?: string,
  timeoutMs?: number | null,
) {
  type T = RpcOutput<P>;
  const scope = scopeKey();
  const queryKey = taggedQueryKey<T>([...scope, proc, input ?? {}]);
  const read: RpcReadMeta = {
    proc,
    input,
    apiBase: currentApiBase(),
    sessionGeneration: currentSessionGeneration(),
    space,
  };
  const queryFn: QueryFunction<T> = async ({ signal }) => {
    if (scopeKey().join("\n") !== scope.join("\n"))
      throw new Error(t`Something went wrong. Try again.`);
    const requestContext = await captureApiRequestContext(spaceId);
    const answer = await rpc(
      proc,
      ...([input, { signal, requestContext, timeoutMs }] as RpcArgs<P>),
    );
    if (scopeKey().join("\n") !== scope.join("\n"))
      throw new Error(t`Something went wrong. Try again.`);
    return answer;
  };
  return { queryKey, queryFn, meta: { rpc: read } };
}

/** A draft containing a secret must never enter query keys, metadata, or persisted reads. */
export async function readPrivateSetting<P extends RpcPath>(
  target: SettingsTarget,
  proc: P,
  input: RpcInput<P>,
): Promise<RpcOutput<P>> {
  const account = target.scope === "account";
  const spaceId = account ? undefined : target.spaceId;
  const scope = () => (account ? sessionScope() : spaceScope(spaceId)).join("\n");
  const expected = scope();
  const context = await captureApiRequestContext(spaceId);
  if (requestScope(context, account) !== expected || scope() !== expected)
    throw new Error(t`Something went wrong. Try again.`);
  const result = await sendWith(context)(proc, input);
  if (scope() !== expected) throw new Error(t`Something went wrong. Try again.`);
  return result;
}

/**
 * One rpc read in the current scope (server, session, space). Its answer is only cached under
 * the scope it was sent in. A `spaceId` sends it to that Space instead of the selected one.
 */
export function rpcQuery<P extends RpcPath>(
  proc: P,
  input?: RpcInput<P>,
  spaceId?: string,
  options?: { timeoutMs?: number | null },
) {
  const space = { id: spaceId ?? selectedSpaceId() ?? null };
  return scopedRpcQuery(() => spaceScope(spaceId), proc, input, space, spaceId, options?.timeoutMs);
}

/** One rpc read of the signed-in user's own data, the same in every space: cached once per session. */
export function accountRpcQuery<P extends RpcPath>(
  proc: P,
  input?: RpcInput<P>,
  options?: { timeoutMs?: number | null },
) {
  return scopedRpcQuery(sessionScope, proc, input, null, undefined, options?.timeoutMs);
}

/**
 * A read of the signed-in user's own data that is not an rpc, cached once per session like
 * `accountRpcQuery`. An answer that arrives after the session changed is refused.
 */
export function accountQuery<T>(name: string, read: () => Promise<T>) {
  const scope = sessionScope();
  const queryKey = taggedQueryKey<T>([...scope, name]);
  const queryFn: QueryFunction<T> = async () => {
    const answer = await read();
    if (sessionScope().join("\n") !== scope.join("\n"))
      throw new Error(t`Something went wrong. Try again.`);
    return answer;
  };
  return { queryKey, queryFn };
}

/**
 * One rpc read of what a settings screen edits: the named Space's copy, or the account's, which is
 * the same whichever Space is selected.
 */
export function targetRpcQuery<P extends RpcPath>(
  target: SettingsTarget,
  proc: P,
  input?: RpcInput<P>,
) {
  return target.scope === "space"
    ? rpcQuery(proc, input, target.spaceId)
    : accountRpcQuery(proc, input);
}

/**
 * The read behind a form, kept apart from every other reader of the same data: sent again each
 * time the screen opens and dropped when it leaves. A draft then starts from what is saved now,
 * never from an earlier visit's copy or one another screen cached.
 */
export function formRead<T>(read: {
  queryKey: DataTag<QueryKey, T, Error>;
  queryFn: QueryFunction<T>;
}) {
  return {
    queryKey: taggedQueryKey<T>([...read.queryKey, "form"]),
    queryFn: read.queryFn,
    gcTime: 0,
    refetchOnMount: "always" as const,
  };
}

/**
 * One rpc write of a save. It is refused once the save's server, session or Space is no longer
 * current. A write the server takes long over, such as starting a computer, names its own timeout.
 */
export type SaveSend = <P extends RpcPath>(
  proc: P,
  input: RpcInput<P>,
  options?: { timeoutMs?: number },
) => Promise<RpcOutput<P>>;

/** Writes with this request context, or with the current one when there is none. */
export function sendWith(requestContext: ApiRequestContext | undefined): SaveSend {
  return (proc, body, options) =>
    rpc(
      proc,
      ...([
        body,
        options || requestContext
          ? { ...options, ...(requestContext && { requestContext }) }
          : undefined,
      ] as RpcArgs<typeof proc>),
    );
}

/**
 * One save and the reads it makes out of date. Only the save can fail it: once it succeeds those
 * reads are marked stale and read again, and a read that fails reports itself, never the save.
 * `pending` is set by the same update as the tap and lasts until those reads are back, so a
 * control never offers the old state in between. `run` does nothing while a save is in flight,
 * even for a second tap in the same tick.
 * A save belongs to the server, session and Space it was started for: the Space selected at the
 * tap, or the `target` the screen names. Its request context is pinned with the tap, and `send`
 * writes with that context and nothing else: the address, the credentials and the scope the save
 * is judged by are one thing, and a write is refused once they are no longer current. The save
 * holds the controls and reports for as long as the screen shows that scope, whatever is selected
 * meanwhile. Once the screen has gone or shows another server, session or Space, a save that ends
 * shows nothing and skips `onSaved` and `onFailed`.
 */
export function useSave<Input = void, Saved = unknown>(options: {
  /** Keep credentials out of the pending and settled state exposed to the screen. */
  sensitive?: boolean;
  save: (input: Input, send: SaveSend) => Promise<Saved>;
  /**
   * What the screen edits when it is not the selected Space: the Space its `rpcQuery` reads name,
   * or the account, as `accountRpcQuery` and `targetRpcQuery` read it.
   */
  target?: SettingsTarget;
  stale?: readonly QueryKey[];
  onSaved?: (saved: Saved, input: Input) => unknown;
  /** For an alert or undoing an optimistic change; `error` is for showing the failure inline. */
  onFailed?: (error: Error, input: Input) => unknown;
  /** `onSaved` leaves the screen, so a success stays pending instead of offering the controls again. */
  closesScreen?: boolean;
}) {
  const { target } = options;
  const account = target?.scope === "account";
  const namedSpace = target?.scope === "space" ? target.spaceId : undefined;
  const scopeKey = () => (account ? sessionScope() : spaceScope(namedSpace)).join("\n");
  const [saves, setSaves] = useState<
    Record<string, { input: Input | undefined; pending: boolean; error: Error | null }>
  >({});
  // React state is a render behind; this is what a second call in the same tick is checked against.
  const inFlight = useRef(new Set<string>());
  // What the screen shows by the time a save ends, which can differ from what it was started for.
  const shownScope = useRef(scopeKey);
  shownScope.current = scopeKey;
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const current = saves[scopeKey()];
  /** Forgets a finished save's error for the scope shown; the same function on every render. */
  const reset = useCallback(() => {
    const scope = shownScope.current();
    setSaves((now) => {
      const { [scope]: shown, ...rest } = now;
      return shown && !shown.pending ? rest : now;
    });
  }, []);
  return {
    run(input: Input) {
      const scope = scopeKey();
      if (inFlight.current.has(scope)) return;
      inFlight.current.add(scope);
      const visibleInput = options.sensitive ? undefined : input;
      setSaves((now) => ({ ...now, [scope]: { input: visibleInput, pending: true, error: null } }));
      const { save, stale = [], onSaved, onFailed, closesScreen } = options;
      const shown = () => mounted.current && shownScope.current() === scope;
      const finish = (error: Error | null) => {
        inFlight.current.delete(scope);
        setSaves((now) => ({ ...now, [scope]: { input: visibleInput, pending: false, error } }));
      };
      // Pinned in the tick `scope` was read in; an account save is sent with the Space selected now.
      const pinned = captureApiRequestContext(namedSpace).then(
        (requestContext) => ({ requestContext }),
        (failure: Error) => ({ failure }),
      );
      const send: SaveSend = async (proc, body, sendOptions) => {
        const pin = await pinned;
        if ("failure" in pin) throw pin.failure;
        const { requestContext } = pin;
        const sent = requestScope(requestContext, account);
        if (sent !== scope || sent !== scopeKey())
          throw new Error(t`Something went wrong. Try again.`);
        return sendWith(requestContext)(proc, body, sendOptions);
      };
      void (async () => {
        const saved = await save(input, send);
        await Promise.all(stale.map((queryKey) => queryClient.invalidateQueries({ queryKey })));
        return saved;
      })().then(
        (saved) => {
          if (!closesScreen || !shown()) finish(null);
          if (shown()) void onSaved?.(saved, input);
        },
        (error: Error) => {
          finish(error);
          if (shown()) void onFailed?.(error, input);
        },
      );
    },
    pending: current?.pending ?? false,
    /** What the pending or failed save was sent with. */
    input: current?.input,
    error: current?.error ?? null,
    reset,
  };
}

/** Forgets every cached read; the session registers this so sign-out never shows old data. */
export function clearQueries(): void {
  queryClient.clear();
}

/**
 * Forgets what one procedure answered, in every Space and for every input, once something outside
 * its readers has changed it. A screen showing it reads it again; the rest start from nothing.
 */
export function resetRpcQueries(proc: RpcPath): Promise<void> {
  return queryClient.resetQueries({ predicate: (query) => query.queryKey.includes(proc) });
}

/**
 * Reads one procedure again, in every Space and for every input, while its readers keep showing
 * the answer they have until the new one arrives.
 */
export function refreshRpcQueries(proc: RpcPath): Promise<void> {
  const filters: QueryFilters = { predicate: (query) => query.queryKey.includes(proc) };
  return refreshQueriesAfterSignal(queryClient, filters);
}

/** Reads `proc` again once any read of it in flight finishes, which open screens may be waiting on. */
export function refreshRpcQueriesAfterInFlight(proc: RpcPath): Promise<void> {
  const filters: QueryFilters = { predicate: (query) => query.queryKey.includes(proc) };
  return refreshQueriesAfterInFlight(queryClient, filters);
}

/** Forgets the reads sent to these Spaces, as when leaving their organization. */
export function removeSpaceQueries(spaceIds: readonly string[]): void {
  const scopes = new Set(spaceIds.map((id) => `space:${id}`));
  queryClient.removeQueries({ predicate: (query) => scopes.has(String(query.queryKey[2])) });
}

/**
 * Retries active reads that failed while the server could not be reached once the server answers
 * again, so open screens recover without the user leaving and reopening them.
 */
export function retryUnreachableQueries(): () => void {
  // Active reads already in flight when the server answers again can still settle with an
  // unreachable error from before recovery; give each such attempt one retry.
  const retryOnSettle = new WeakSet<Query>();
  const stopWatchingCache = queryClient.getQueryCache().subscribe((event) => {
    if (event.type === "removed") {
      retryOnSettle.delete(event.query);
      return;
    }
    if (event.type !== "updated" || !retryOnSettle.has(event.query)) return;
    if (event.action.type === "success") {
      retryOnSettle.delete(event.query);
      return;
    }
    if (event.action.type !== "error") return;
    retryOnSettle.delete(event.query);
    if (
      isServerReachable() &&
      event.query.isActive() &&
      isServerUnreachable(event.query.state.error)
    ) {
      void queryClient.refetchQueries({
        queryKey: event.query.queryKey,
        exact: true,
        type: "active",
      });
    }
  });
  const stopWatchingReachable = subscribeServerReachable(() => {
    if (!isServerReachable()) return;
    for (const query of queryClient.getQueryCache().findAll({ type: "active" })) {
      if (query.state.fetchStatus === "fetching") retryOnSettle.add(query);
    }
    void queryClient.refetchQueries({
      type: "active",
      predicate: (query) =>
        query.state.status === "error" && isServerUnreachable(query.state.error),
    });
  });
  return () => {
    stopWatchingReachable();
    stopWatchingCache();
  };
}
