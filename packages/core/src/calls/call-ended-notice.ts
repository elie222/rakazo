/**
 * Holds a short ended-call notice, then clears it. A later announce or clear
 * cancels the previous hold. Watchers hear announce, clear, and expiry.
 */
export function createCallEndedNoticeStore<T>(holdMs: number) {
  let notice: T | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;
  const watchers = new Set<() => void>();

  const emit = (): void => {
    for (const watcher of [...watchers]) watcher();
  };

  const clear = (): void => {
    generation += 1;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (notice === null) return;
    notice = null;
    emit();
  };

  const announce = (next: T): void => {
    generation += 1;
    if (timer !== null) clearTimeout(timer);
    notice = next;
    const current = generation;
    timer = setTimeout(() => {
      if (current !== generation) return;
      timer = null;
      notice = null;
      emit();
    }, holdMs);
    emit();
  };

  return {
    subscribe: (watcher: () => void): (() => void) => {
      watchers.add(watcher);
      return () => {
        watchers.delete(watcher);
      };
    },
    get: (): T | null => notice,
    clear,
    announce,
  };
}
