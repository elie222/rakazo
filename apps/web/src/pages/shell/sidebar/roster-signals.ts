import type { RosterSignals } from "../use-browser-notifications";

/**
 * Re-reads the roster on each server signal, including the one each (re)connection opens with,
 * and each return to the window. One during the page's own first load waits for it: a refresh
 * racing that load can redirect away from a chat it is still opening, or keep it from sending an
 * empty organization to onboarding, but the change it reports may postdate that load's read.
 */
export function createRosterSignals(refresh: (own?: boolean) => void) {
  let loading = true;
  let missed = false;
  let missedOwn = false;
  const signals: RosterSignals & { firstLoadSettled: () => void } = {
    changed(own = false) {
      if (loading) {
        missed = true;
        missedOwn ||= own;
      } else refresh(own);
    },
    firstLoadSettled() {
      if (!loading) return;
      loading = false;
      if (missed) refresh(missedOwn);
    },
  };
  return signals;
}
