import type { ChatModelChoice } from "@autobots/core";
import type { Href } from "expo-router";
import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";

export type ModelPickerRequest = {
  title?: string;
  connectionNotice?: string;
  emptyMessage?: string;
  choices: ChatModelChoice[];
  /** Providers that need a connection first, listed after the models. */
  connectChoices?: ChatModelChoice[];
  selectedKey: string;
  providerLabel?: string;
  onSelect: (choice: ChatModelChoice) => void;
  /** A choice that continues elsewhere replaces the picker with that screen. */
  continueTo?: (choice: ChatModelChoice) => Href | undefined;
};

let nextId = 0;
const requests = new Map<string, { request: ModelPickerRequest; listeners: Set<() => void> }>();

/** Ephemeral, owner-scoped picker requests; never serialized into links or storage. */
export function openModelPicker(request: ModelPickerRequest): string {
  const id = String(++nextId);
  requests.set(id, { request, listeners: new Set() });
  return id;
}

export function modelPickerRequest(id: string): ModelPickerRequest | undefined {
  return requests.get(id)?.request;
}

export function useModelPickerRequest(id: string): ModelPickerRequest | undefined {
  const store = useMemo(() => {
    // Keep the last choices visible during the transition after a pick closes the request.
    const entry = requests.get(id);
    return {
      read: () => entry?.request,
      subscribe: (listener: () => void) => {
        entry?.listeners.add(listener);
        return () => void entry?.listeners.delete(listener);
      },
    };
  }, [id]);
  return useSyncExternalStore(store.subscribe, store.read);
}

/** Keep the open picker backed by the settings screen's latest reads. */
export function useLiveModelPicker<T>(
  open: (request: ModelPickerRequest) => string,
  build: (intent: T) => ModelPickerRequest,
): (intent: T) => void {
  const active = useRef<{ id: string; intent: T } | null>(null);
  useLayoutEffect(() => {
    const picker = active.current;
    const entry = picker && requests.get(picker.id);
    if (!entry) return;
    entry.request = build(picker.intent);
    for (const listener of entry.listeners) listener();
  });
  return (intent) => {
    active.current = { id: open(build(intent)), intent };
  };
}

export function closeModelPicker(id: string): void {
  requests.delete(id);
}

export function selectPickerModel(id: string, key: string): Href | boolean {
  const request = modelPickerRequest(id);
  const choice = [...(request?.choices ?? []), ...(request?.connectChoices ?? [])].find(
    (entry) => entry.key === key,
  );
  if (!request || !choice) return false;
  requests.delete(id);
  const next = request.continueTo?.(choice);
  if (next) return next;
  request.onSelect(choice);
  return true;
}
