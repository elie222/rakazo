import { bestEffort } from "@rakazo/logging/best-effort";

export function createDevicePreference<T>({
  key,
  initialValue,
  parse,
  serialize,
}: {
  key: string;
  initialValue?: T;
  parse: (raw: string | null) => T;
  serialize: (value: T) => string | null;
}) {
  let value = initialValue ?? parse(null);
  let loaded = false;
  let loading: Promise<T> | undefined;
  let writes = Promise.resolve();
  const listeners = new Set<() => void>();

  function update(next: T) {
    if (next === value) return;
    value = next;
    for (const listener of listeners) {
      void bestEffort(
        `preference listener ${key}`,
        new Promise<void>((resolve) => resolve(listener())),
      );
    }
  }

  async function write(next: T) {
    const store = await import("expo-secure-store");
    const raw = serialize(next);
    if (raw === null) await store.deleteItemAsync(key);
    else await store.setItemAsync(key, raw);
  }
  return {
    get: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    load() {
      if (loaded) return Promise.resolve(value);
      loading ??= (async () => {
        try {
          const store = await import("expo-secure-store");
          const raw = await store.getItemAsync(key);
          if (!loaded) {
            loaded = true;
            update(parse(raw));
          }
        } catch {
          // A cold PushKit launch can leave SecureStore locked. Retry on the next read.
        } finally {
          loading = undefined;
        }
        return value;
      })();
      return loading;
    },
    async set(next: T) {
      loaded = true;
      writes = writes.then(() => bestEffort(`save preference ${key}`, write(next)));
      update(next);
      await writes;
      return next;
    },
  };
}
