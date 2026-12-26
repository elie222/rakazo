import * as SecureStore from "expo-secure-store";
import { useSyncExternalStore } from "react";
import { I18nManager, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { crossesWindow } from "./fold-layout";
import type { FoldRegion } from "./fold-regions";
import { useFoldRegions } from "./fold-regions";

const INBOX_MIN_WIDTH = 240;
const CONTENT_MIN_WIDTH = 360;
const INBOX_WIDTH_KEY = "rakazo.inbox-width";

type SplitState = {
  hidden: boolean;
  chosenWidth: number | null;
  composerFocused: boolean;
  composerReveal: boolean;
  portraitChat: string | null;
  portraitReveal: boolean;
};
let state: SplitState = {
  hidden: false,
  chosenWidth: null,
  composerFocused: false,
  composerReveal: false,
  portraitChat: null,
  portraitReveal: false,
};
const listeners = new Set<() => void>();

function update(next: Partial<SplitState>) {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

/** A space heading must not leave a pane making requests in another space. */
export function closesSplitPane(
  pathname: string,
  paneSpaceId: string | null,
  selectedSpaceId: string,
): boolean {
  return pathname !== "/" && paneSpaceId !== selectedSpaceId;
}

/**
 * The window keeps the chat list beside the open chat when both fit at their narrowest: an
 * unfolded foldable or a tablet. A camera cutout on the list's edge leaves less room.
 */
export function splitsWindow(windowWidth: number, edgeInset = 0): boolean {
  return windowWidth - edgeInset >= INBOX_MIN_WIDTH + CONTENT_MIN_WIDTH;
}

/**
 * The list keeps the width it was dragged to, within what leaves the chat readable. A camera
 * cutout on the list's edge takes from the pane, so its default and minimum widths add it.
 */
export function inboxPaneWidth(
  windowWidth: number,
  chosenWidth: number | null = null,
  edgeInset = 0,
): number {
  const narrowest = INBOX_MIN_WIDTH + edgeInset;
  const preferred =
    chosenWidth ?? Math.min(380, Math.max(300, (windowWidth - edgeInset) / 3)) + edgeInset;
  const widest = Math.max(narrowest, windowWidth - CONTENT_MIN_WIDTH);
  return Math.round(Math.min(widest, Math.max(narrowest, preferred)));
}

/** Drag translation uses physical X; the RTL inbox grows towards the left. */
export function inboxPaneWidthDuringDrag(
  windowWidth: number,
  startWidth: number,
  translationX: number,
  rtl: boolean,
  edgeInset = 0,
): number {
  return inboxPaneWidth(windowWidth, startWidth + (rtl ? -translationX : translationX), edgeInset);
}

/**
 * A portrait tablet or unfolded foldable is wide enough for the list beside the chat, but the
 * keyboard leaves the chat cramped. Landscape keeps the list.
 */
export function hidesInboxForComposer(
  windowWidth: number,
  windowHeight: number,
  composerFocused: boolean,
  folded: boolean,
  edgeInset = 0,
  composerReveal = false,
): boolean {
  return hidesInboxInPortrait(
    windowWidth,
    windowHeight,
    folded,
    edgeInset,
    false,
    false,
    composerFocused,
    composerReveal,
  );
}

/** Portrait split hides the list after a chat is opened, and while the composer has focus. */
export function hidesInboxInPortrait(
  windowWidth: number,
  windowHeight: number,
  folded: boolean,
  edgeInset: number,
  chatOpen: boolean,
  chatReveal: boolean,
  composerFocused: boolean,
  composerReveal: boolean,
): boolean {
  if (folded || !splitsWindow(windowWidth, edgeInset) || windowWidth >= windowHeight) return false;
  return (chatOpen && !chatReveal) || (composerFocused && !composerReveal);
}

/** Hides the chat list so the open chat fills a wide window, or brings it back. */
export function setInboxHidden(hidden: boolean) {
  if (hidden) {
    if (state.hidden !== true || state.composerReveal)
      update({ hidden: true, composerReveal: false });
    return;
  }
  const composerReveal = state.composerFocused;
  if (
    state.hidden !== false ||
    state.composerReveal !== composerReveal ||
    (state.portraitChat !== null && !state.portraitReveal)
  ) {
    update({ hidden: false, composerReveal, portraitReveal: true });
  }
}

/** A chat is open in the split pane, so a portrait window can give it the full width. */
export function setPortraitChat(chatKey: string | null) {
  if (state.portraitChat === chatKey) return;
  update({ portraitChat: chatKey, portraitReveal: false });
}

/** The message box has focus, so a portrait split can give the chat the full width. */
export function setComposerFocused(focused: boolean) {
  if (state.composerFocused === focused && (focused || !state.composerReveal)) return;
  update({
    composerFocused: focused,
    composerReveal: focused ? state.composerReveal : false,
  });
}

export function chooseInboxWidth(width: number) {
  const chosenWidth = Math.round(width);
  update({ chosenWidth });
  void SecureStore.setItemAsync(INBOX_WIDTH_KEY, String(chosenWidth)).catch(() => undefined);
}

export async function loadInboxWidth() {
  try {
    const stored = Number(await SecureStore.getItemAsync(INBOX_WIDTH_KEY));
    if (Number.isFinite(stored) && stored > 0 && state.chosenWidth === null) {
      update({ chosenWidth: stored });
    }
  } catch {
    // Keep the default width when SecureStore is unavailable.
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const currentState = () => state;

/**
 * split: the window is wide enough for the chat list and a chat side by side.
 * inboxShown: the list is beside the screen; a book-like fold keeps it there so no column
 * straddles the hinge.
 * contentWidth: what is left for the screen beside the list.
 */
export function useSplitView() {
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const folds = useFoldRegions();
  const { hidden, chosenWidth, composerFocused, composerReveal, portraitChat, portraitReveal } =
    useSyncExternalStore(subscribe, currentState, currentState);
  const edgeInset = I18nManager.isRTL ? insets.right : insets.left;
  const split = splitsWindow(width, edgeInset);
  const { inboxWidth, gap, folded } = splitPaneLayout(width, height, chosenWidth, folds, edgeInset);
  const portraitHides = hidesInboxInPortrait(
    width,
    height,
    folded,
    edgeInset,
    portraitChat !== null,
    portraitReveal,
    composerFocused,
    composerReveal,
  );
  const inboxShown = split && ((!hidden && !portraitHides) || folded);
  return {
    split,
    inboxHidden: hidden || portraitHides,
    inboxShown,
    inboxWidth,
    foldGap: gap,
    foldActive: folded,
    windowWidth: width,
    edgeInset,
    contentWidth: inboxShown ? width - inboxWidth - gap : width,
  };
}

/** A vertical division already includes its safety margins in window coordinates. */
export function splitPaneLayout(
  width: number,
  height: number,
  chosenWidth: number | null,
  regions: FoldRegion[],
  edgeInset = 0,
): { inboxWidth: number; gap: number; folded: boolean } {
  const fold = regions.find(
    (region) =>
      crossesWindow(region, width, height) &&
      region.height > region.width &&
      region.x >= INBOX_MIN_WIDTH &&
      width - region.x - region.width >= CONTENT_MIN_WIDTH,
  );
  return splitsWindow(width, edgeInset) && fold
    ? { inboxWidth: fold.x, gap: fold.width, folded: true }
    : { inboxWidth: inboxPaneWidth(width, chosenWidth, edgeInset), gap: 0, folded: false };
}
