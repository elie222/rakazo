import type { QueryClient } from "@tanstack/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { useQueryUserId } from "../query/query";

/**
 * Invite requests a Space has in flight. A kind is counted, not only flagged: a link and an email
 * can be created at once, and the hold on cancelling lasts until the last of them ends.
 */
type Requests = { creating: number; cancelling: number };
type Kind = keyof Requests;

type Store = {
  /** By signed-in user and Space, each for only as long as it has a request in flight. */
  spaces: Map<string, Requests>;
  subscribe(listener: () => void): () => void;
  changed(): void;
};

const NONE: Requests = { creating: 0, cancelling: 0 };
/**
 * One per QueryClient, which holds what a session has read: a Space opened again sees the requests
 * an earlier screen left in flight, and nothing crosses into another client.
 */
const stores = new WeakMap<QueryClient, Store>();

function storeOf(queryClient: QueryClient): Store {
  let store = stores.get(queryClient);
  if (!store) {
    const listeners = new Set<() => void>();
    store = {
      spaces: new Map(),
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      changed() {
        for (const listener of listeners) listener();
      },
    };
    stores.set(queryClient, store);
  }
  return store;
}

/** Runs a request and counts it in its Space until it settles, however it settles. */
async function track<T>(store: Store, key: string, kind: Kind, request: () => Promise<T>) {
  const count = (by: 1 | -1) => {
    const before = store.spaces.get(key) ?? NONE;
    const after = { ...before, [kind]: before[kind] + by };
    if (after.creating || after.cancelling) store.spaces.set(key, after);
    else store.spaces.delete(key);
    store.changed();
  };
  count(1);
  try {
    return await request();
  } finally {
    count(-1);
  }
}

/**
 * The invite requests a Space has in flight, whichever screen started them. A screen knows only
 * the saves it holds itself, so a Space opened again while a request is still on its way would
 * otherwise let a cancel meet an invite being created, or the other way round.
 */
export function useSpaceInviteRequests(spaceId: string) {
  const queryClient = useQueryClient();
  const store = storeOf(queryClient);
  const userId = useQueryUserId();
  const key = JSON.stringify([userId, spaceId]);
  const requests = useSyncExternalStore(store.subscribe, () => store.spaces.get(key) ?? NONE);
  return {
    ...requests,
    track: <T>(kind: Kind, request: () => Promise<T>) => track(store, key, kind, request),
  };
}
