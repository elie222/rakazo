import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

/** A save owns its scope until settlement. Only the screen still showing it gets callbacks. */
export function useScopedSave<Input, Saved, Scope extends { key: string }>(options: {
  scopeNow: () => Scope;
  sensitive?: boolean;
  closesScreen?: boolean;
  save: (input: Input, scope: Scope) => Promise<Saved>;
  onSaved?: (saved: Saved, input: Input) => unknown;
  onFailed?: (error: Error, input: Input) => unknown;
  onError?: (error: unknown) => void;
}) {
  const { scopeNow } = options;
  const [saves, setSaves] = useState<
    Record<string, { input: Input | undefined; pending: boolean; error: Error | null }>
  >({});
  // React state is a render behind; this is what a second call in the same tick is checked against.
  const inFlight = useRef(new Set<string>());
  // What the screen shows by the time a save ends, which can differ from what it was started for.
  const shownScope = useRef(scopeNow);
  useLayoutEffect(() => {
    shownScope.current = scopeNow;
  }, [scopeNow]);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const current = saves[scopeNow().key];
  /** Forgets a finished save's error for the scope shown; the same function on every render. */
  const reset = useCallback(() => {
    const { key: scope } = shownScope.current();
    setSaves((now) => {
      const { [scope]: shown, ...rest } = now;
      return shown && !shown.pending ? rest : now;
    });
  }, []);
  return {
    run(input: Input) {
      const scope = scopeNow();
      const { key } = scope;
      if (inFlight.current.has(key)) return;
      inFlight.current.add(key);
      const visibleInput = options.sensitive ? undefined : input;
      setSaves((now) => ({ ...now, [key]: { input: visibleInput, pending: true, error: null } }));
      const { save, onSaved, onError, onFailed, closesScreen } = options;
      const shown = () => mounted.current && shownScope.current().key === key;
      const finish = (error: Error | null) => {
        inFlight.current.delete(key);
        const result = { input: visibleInput, pending: false, error };
        if (mounted.current) setSaves((now) => ({ ...now, [key]: result }));
        return result;
      };
      void (async () => save(input, scope))().then(
        async (saved) => {
          const settledSave = !closesScreen || !shown() ? finish(null) : null;
          if (!shown()) return;
          try {
            await onSaved?.(saved, input);
          } catch (error) {
            if (!settledSave) finish(error as Error);
            else if (mounted.current) {
              setSaves((now) => {
                if (now[key] !== settledSave) return now;
                return { ...now, [key]: { ...settledSave, error: error as Error } };
              });
            }
            if (shown()) onError?.(error);
          }
        },
        (error: Error) => {
          finish(error);
          if (!shown()) return;
          onError?.(error);
          void onFailed?.(error, input);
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
