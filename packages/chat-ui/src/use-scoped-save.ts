import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ScopedSaveEntry } from "./scoped-save-state.js";
import {
  failAfterSavedEntry,
  finishSaveEntry,
  isScopeShown,
  resetSaveEntry,
  shouldSettleOnSuccess,
  startSaveEntry,
} from "./scoped-save-state.js";

let saveTokens = 0;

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
  const [saves, setSaves] = useState<Record<string, ScopedSaveEntry<Input>>>({});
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
      const next = resetSaveEntry(now[scope]);
      if (next === now[scope]) return now;
      const { [scope]: _, ...rest } = now;
      return rest;
    });
  }, []);
  return {
    run(input: Input) {
      const scope = scopeNow();
      const { key } = scope;
      if (inFlight.current.has(key)) return;
      inFlight.current.add(key);
      const token = ++saveTokens;
      const started = startSaveEntry(input, Boolean(options.sensitive), token);
      const visibleInput = started.input;
      setSaves((now) => ({ ...now, [key]: started }));
      const { save, onSaved, onError, onFailed, closesScreen } = options;
      const shown = () => isScopeShown(mounted.current, shownScope.current().key, key);
      const finish = (error: Error | null) => {
        inFlight.current.delete(key);
        const result = finishSaveEntry(visibleInput, error, token);
        if (mounted.current) setSaves((now) => ({ ...now, [key]: result }));
        return result;
      };
      void (async () => save(input, scope))().then(
        async (saved) => {
          const settledSave = shouldSettleOnSuccess(Boolean(closesScreen), shown())
            ? finish(null)
            : null;
          if (!shown()) return;
          try {
            await onSaved?.(saved, input);
          } catch (error) {
            if (!settledSave) finish(error as Error);
            else if (mounted.current) {
              setSaves((now) => {
                const updated = failAfterSavedEntry(now[key], settledSave.token, error as Error);
                if (updated === now[key] || !updated) return now;
                return { ...now, [key]: updated };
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
