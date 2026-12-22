import { createRefreshCoalescer } from "@rakazo/core";
import { useCallback, useEffect, useRef } from "react";

export function useInboxLoader(fetchBots: () => Promise<boolean | undefined>) {
  const reload = useRef<(() => Promise<boolean | undefined>) | null>(null);

  useEffect(() => {
    let result: boolean | undefined;
    const coalescer = createRefreshCoalescer(async () => {
      result = await fetchBots();
    });
    reload.current = async () => {
      await coalescer.invalidate();
      return result;
    };
    return () => {
      coalescer.dispose();
      reload.current = null;
    };
  }, [fetchBots]);

  // A reorder can finish after its inbox has gone away.
  return useCallback(async () => reload.current?.(), []);
}
