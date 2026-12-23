import type { ScopedSaveEntry } from "./scoped-save-state.js";
import {
  failAfterSavedEntry,
  finishSaveEntry,
  isScopeShown,
  resetSaveEntry,
  shouldSettleOnSuccess,
  startSaveEntry,
} from "./scoped-save-state.js";

type ScopeKey = "a" | "b";
type SavePhase = "idle" | "saving" | "onSaved";

let mounted = true;
let shownScope: ScopeKey = "a";
let nextToken = 0;

let phaseA: SavePhase = "idle";
let tokenA = 0;
let settledTokenA = 0;
let entryA: ScopedSaveEntry<string, string> | null = null;

let phaseB: SavePhase = "idle";
let tokenB = 0;
let settledTokenB = 0;
let entryB: ScopedSaveEntry<string, string> | null = null;

let lastCallbackValid = true;
let resetDroppedPending = false;

export function switchToA() {
  if (!mounted || shownScope === "a") return;
  shownScope = "a";
}

export function switchToB() {
  if (!mounted || shownScope === "b") return;
  shownScope = "b";
}

export function unmount() {
  if (!mounted) return;
  mounted = false;
}

export function startSave() {
  if (!mounted || nextToken >= 3) return;
  if (shownScope === "a") {
    if (phaseA === "saving") return;
    nextToken += 1;
    phaseA = "saving";
    tokenA = nextToken;
    entryA = startSaveEntry("secret", true, tokenA);
  } else {
    if (phaseB === "saving") return;
    nextToken += 1;
    phaseB = "saving";
    tokenB = nextToken;
    entryB = startSaveEntry("draft", false, tokenB);
  }
}

export function resolveSave(closesScreen: boolean) {
  if (phaseA === "saving") {
    const shown = isScopeShown(mounted, shownScope, "a");
    if (shouldSettleOnSuccess(closesScreen, shown)) {
      const finished = finishSaveEntry<string, string>(undefined, null, tokenA);
      if (mounted) entryA = finished;
      settledTokenA = tokenA;
      phaseA = shown ? "onSaved" : "idle";
    } else {
      settledTokenA = 0;
      phaseA = "onSaved";
    }
    if (phaseA === "onSaved" && (!mounted || shownScope !== "a")) {
      lastCallbackValid = false;
    }
    return;
  }
  if (phaseB === "saving") {
    const shown = isScopeShown(mounted, shownScope, "b");
    if (shouldSettleOnSuccess(closesScreen, shown)) {
      const finished = finishSaveEntry<string, string>("draft", null, tokenB);
      if (mounted) entryB = finished;
      settledTokenB = tokenB;
      phaseB = shown ? "onSaved" : "idle";
    } else {
      settledTokenB = 0;
      phaseB = "onSaved";
    }
    if (phaseB === "onSaved" && (!mounted || shownScope !== "b")) {
      lastCallbackValid = false;
    }
  }
}

export function onSavedSucceeds() {
  if (phaseA === "onSaved") {
    phaseA = "idle";
    settledTokenA = 0;
  } else if (phaseB === "onSaved") {
    phaseB = "idle";
    settledTokenB = 0;
  }
}

export function onSavedThrows() {
  if (phaseA === "onSaved") {
    if (settledTokenA === 0) {
      if (mounted) entryA = finishSaveEntry<string, string>(undefined, "onSaved-err", tokenA);
    } else if (mounted) {
      entryA = failAfterSavedEntry(entryA ?? undefined, settledTokenA, "onSaved-err") ?? null;
    }
    phaseA = "idle";
    settledTokenA = 0;
    return;
  }
  if (phaseB === "onSaved") {
    if (settledTokenB === 0) {
      if (mounted) entryB = finishSaveEntry<string, string>("draft", "onSaved-err", tokenB);
    } else if (mounted) {
      entryB = failAfterSavedEntry(entryB ?? undefined, settledTokenB, "onSaved-err") ?? null;
    }
    phaseB = "idle";
    settledTokenB = 0;
  }
}

export function rejectSave() {
  if (phaseA === "saving") {
    phaseA = "idle";
    if (mounted) entryA = finishSaveEntry<string, string>(undefined, "save-err", tokenA);
    return;
  }
  if (phaseB === "saving") {
    phaseB = "idle";
    if (mounted) entryB = finishSaveEntry<string, string>("draft", "save-err", tokenB);
  }
}

export function resetShown() {
  if (!mounted) return;
  if (shownScope === "a") {
    const wasPending = entryA?.pending === true;
    entryA = resetSaveEntry(entryA ?? undefined) ?? null;
    if (wasPending && !entryA?.pending) resetDroppedPending = true;
  } else {
    const wasPending = entryB?.pending === true;
    entryB = resetSaveEntry(entryB ?? undefined) ?? null;
    if (wasPending && !entryB?.pending) resetDroppedPending = true;
  }
}

export function sensitiveNeverExposesInput() {
  return entryA === null || entryA.input === undefined;
}

export function callbacksOnlyReachShownScope() {
  return lastCallbackValid;
}

export function resetNeverDropsPending() {
  return !resetDroppedPending;
}

export function savingScopeAlwaysPendingWhenMounted() {
  if (!mounted) return true;
  const aOk = phaseA !== "saving" || entryA?.pending === true;
  const bOk = phaseB !== "saving" || entryB?.pending === true;
  return aOk && bOk;
}
