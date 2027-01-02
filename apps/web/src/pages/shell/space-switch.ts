import type { AppBootstrap, Space } from "@rakazo/contracts";
import { createListeners } from "@rakazo/core";
import { useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import type { NavigateFunction, NavigateOptions, To } from "react-router-dom";

/**
 * Switching spaces in place: the shell is keyed by this counter, so a switch
 * throws away every piece of the previous space's state, as a reload would,
 * without reloading the page.
 */
let epoch = 0;
const listeners = createListeners();
/** Resolves the transition currently waiting for the new shell, if any. */
let shellReady: (() => void) | null = null;
let activeTransitions = 0;

/** The longest the old screen is held while the new space's shell renders. */
const READY_TIMEOUT_MS = 1_500;
const SWITCHING_CLASS = "rk-space-switching";

export function useSpaceEpoch(): number {
  return useSyncExternalStore(listeners.subscribe, () => epoch);
}

/**
 * Remounts the shell for another space. `commit` selects the space and moves
 * the route; it returns false to abandon the switch, and then nothing remounts.
 * A shell that can draw its bots and conversation in its first frame (`complete`)
 * replaces the old screen at once. Otherwise, where the browser supports view
 * transitions, the old screen stays up until the new shell has them, then
 * crossfades to it, so nothing flashes empty. `commit` runs after the old screen is captured, so the
 * old shell keeps talking to its own space until then.
 */
export function remountShellForSpace(commit: () => boolean, complete = false): void {
  const remount = () => {
    if (!commit()) return false;
    epoch += 1;
    listeners.emit();
    return true;
  };
  if (complete) {
    flushSync(() => void remount());
    return;
  }
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  if (typeof document.startViewTransition !== "function" || reducedMotion) {
    remount();
    return;
  }
  const root = document.documentElement;
  activeTransitions += 1;
  root.classList.add(SWITCHING_CLASS);
  const transition = document.startViewTransition(async () => {
    let resolveReady = () => {};
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
      window.setTimeout(resolve, READY_TIMEOUT_MS);
    });
    shellReady = resolveReady;
    let remounted = false;
    flushSync(() => {
      remounted = remount();
    });
    if (remounted) await ready;
    if (shellReady === resolveReady) shellReady = null;
  });
  const release = () => {
    activeTransitions -= 1;
    if (activeTransitions === 0) root.classList.remove(SWITCHING_CLASS);
  };
  // Skipped or interrupted transitions (a hidden tab) reject; release without an unhandled rejection.
  transition.ready.catch(() => {});
  void transition.finished.then(release, release);
}

/** Called by the shell once its bots and conversation are on screen. */
export function markShellReady(): void {
  shellReady?.();
}

/** Async work from a departing shell must not move the next shell's route. */
export function guardShellNavigate(
  getNavigate: () => NavigateFunction,
  isAlive: () => boolean,
): NavigateFunction {
  return (to: To | number, options?: NavigateOptions) => {
    if (!isAlive()) return;
    const navigate = getNavigate();
    return typeof to === "number" ? navigate(to) : navigate(to, options);
  };
}

/**
 * What a space visited before opens with: its saved chat, beside the sidebar on screen now. The
 * sidebar saved with it is from the last visit, so chats deleted or renamed since would come back.
 * Nothing when the chat to open was added since: the space loads first, or another chat would show.
 */
export function seedForSwitch(
  saved: AppBootstrap,
  shown: Space[],
  { botId, groupId }: { botId?: string; groupId?: string },
): AppBootstrap | undefined {
  const space = shown.find(({ id }) => id === saved.me.spaceId);
  const seed = space
    ? {
        ...saved,
        spaces: shown,
        bots: relist(saved.bots, space.bots),
        groups: relist(saved.groups, space.groups),
        botSections: space.botSections,
      }
    : saved;
  const hasChat = groupId
    ? seed.groups.some(({ id }) => id === groupId)
    : !botId || seed.bots.some(({ id }) => id === botId);
  return hasChat ? seed : undefined;
}

/** The `shown` rows over their saved records. One added since has no record until the load answers. */
function relist<T extends { id: string }>(saved: T[], shown: (Partial<T> & { id: string })[]): T[] {
  const records = new Map(saved.map((record) => [record.id, record]));
  return shown.flatMap((row) => {
    const record = records.get(row.id);
    return record ? [{ ...record, ...row }] : [];
  });
}

export function spaceSwitchDecision(
  currentRequest: boolean,
  startedPathname: string,
  pathname: string,
  hasCall: boolean,
): "abandon" | "reload" | "commit" {
  if (!currentRequest || pathname !== startedPathname) return "abandon";
  return hasCall ? "reload" : "commit";
}
