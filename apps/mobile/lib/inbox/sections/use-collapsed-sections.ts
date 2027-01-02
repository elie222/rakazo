import { createListeners } from "@rakazo/core";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { CollapsedSections } from "./collapsed-sections";
import { loadCollapsedSections, saveCollapsedSections } from "./collapsed-sections";

// The share picker can sit above a mounted inbox. Both edit the same device preference.
const listeners = createListeners();
let current: CollapsedSections | null = null;
let pending: ReturnType<typeof loadCollapsedSections> | undefined;
let keepWarm = false;

function snapshot() {
  return current;
}

function publish(value: CollapsedSections) {
  current = value;
  listeners.emit();
}

/** Loads collapsed sections during startup so the first inbox render is already folded without a spinner. */
export async function preloadCollapsedSections(): Promise<void> {
  keepWarm = true;
  if (current) return;
  const read = pending ?? loadCollapsedSections();
  pending = read;
  const stored = await read;
  if (pending === read) publish(stored ?? { keys: new Set() });
}

function subscribe(notify: () => void) {
  const unsubscribe = listeners.subscribe(notify);
  if (listeners.size === 1 && !current) {
    const read = pending ?? loadCollapsedSections();
    pending = read;
    void read.then((stored) => {
      if (pending === read) publish(stored ?? { keys: new Set() });
    });
  }
  return () => {
    unsubscribe();
    if (!listeners.size && !keepWarm) {
      pending = undefined;
      current = null;
    }
  };
}

/**
 * Roster parent bot ids and section heading keys, kept on this device for the last account
 * that changed them. `loaded` turns true once they are read, so the inbox can wait for them and
 * sections don't fold on launch.
 */
export function useCollapsedSections(userId: string | undefined) {
  const collapsedSections = useSyncExternalStore(subscribe, snapshot);
  const collapsed = useMemo(
    () =>
      collapsedSections && collapsedSections.userId === userId
        ? collapsedSections.keys
        : new Set<string>(),
    [collapsedSections, userId],
  );
  const toggleCollapsed = useCallback(
    (key: string) => {
      if (!current) return;
      const next = new Set(current.userId === userId ? current.keys : []);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      if (userId) saveCollapsedSections(userId, next);
      publish({ userId, keys: next });
    },
    [userId],
  );
  return { collapsed, toggleCollapsed, loaded: collapsedSections !== null };
}
