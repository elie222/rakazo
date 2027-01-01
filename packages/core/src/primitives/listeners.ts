export type Listeners<T = void> = {
  emit: [T] extends [void] ? () => void : (value: T) => void;
  subscribe: (listener: [T] extends [void] ? () => void : (value: T) => void) => () => void;
  clear: () => void;
  readonly size: number;
};

/** Listeners notified together; each subscription returns an idempotent unsubscribe callback. */
export function createListeners<T = void>(): Listeners<T> {
  const listeners = new Set<(...args: unknown[]) => void>();
  return {
    emit(...args: unknown[]) {
      for (const listener of listeners) listener(...args);
    },
    subscribe(listener: (...args: unknown[]) => void) {
      listeners.add(listener);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        listeners.delete(listener);
      };
    },
    clear() {
      listeners.clear();
    },
    get size() {
      return listeners.size;
    },
  } as Listeners<T>;
}
