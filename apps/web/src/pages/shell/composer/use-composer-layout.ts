import type { UIEvent } from "react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";

/** Above one line (~28px); two lines clear this. */
const COMPOSER_SINGLE_LINE_MAX_PX = 36;
/** One-line `gap-x-3.5`, subtracted on each side of the text. */
const COMPOSER_ONE_LINE_GAP_PX = 14;
/** Narrower than the expand check so a draft at the edge cannot flip. */
const COMPOSER_COLLAPSE_SLACK_PX = 16;

/** The field width a one-line layout gives the text between the controls. */
function oneLineFieldWidth(betweenControls: number) {
  return betweenControls - 2 * COMPOSER_ONE_LINE_GAP_PX;
}

/** The one-line field's smallest width from its grid track (`min(8rem, 25%)`). */
function oneLineMinimumFieldWidth(bar: HTMLElement | null) {
  if (!bar) return 0;
  const style = getComputedStyle(bar);
  const contentWidth =
    bar.clientWidth -
    (Number.parseFloat(style.paddingLeft) || 0) -
    (Number.parseFloat(style.paddingRight) || 0);
  const rootFontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  return Math.min(8 * rootFontSize, contentWidth * 0.25);
}

/**
 * The width a one-line field would have. When the field is expanded the controls
 * sit in the second row, so the gap between them is not that width; never go
 * below the field track's minimum.
 */
function oneLineFieldWidthForLayout(
  bar: HTMLElement | null,
  betweenControls: number,
  expanded: boolean,
) {
  const width = oneLineFieldWidth(betweenControls);
  return expanded ? Math.max(width, oneLineMinimumFieldWidth(bar)) : width;
}

/** A placeholder needs the full-width row only when it would wrap in the one-line field. */
export function placeholderNeedsFullWidth(placeholderWidth: number, fieldWidth: number) {
  return placeholderWidth > 0 && placeholderWidth > fieldWidth;
}

/** The bar's corner radius: a full end cap on one line, tighter once the text wraps. */
const radius = (expanded: boolean) => (expanded ? "18px" : "26px");

/** The same decelerating curve and length the space switch uses to bring in its new view. */
export const COMPOSER_GROW_TIMING = {
  duration: 220,
  easing: "cubic-bezier(0.22, 0.61, 0.36, 1)",
} as const;

type ComposerLayout = { height: number; barHeight: number; fieldX: number; fieldY: number };

/** `height` is the whole composer's. The bar grows upward, so `fieldY` is from its bottom edge. */
function readComposerLayout(
  bar: HTMLElement | null,
  field: HTMLElement | null,
): ComposerLayout | null {
  if (!bar?.parentElement || !field) return null;
  const barBox = bar.getBoundingClientRect();
  const fieldBox = field.getBoundingClientRect();
  return {
    height: bar.parentElement.getBoundingClientRect().height,
    barHeight: barBox.height,
    fieldX: fieldBox.left,
    fieldY: fieldBox.top - barBox.bottom,
  };
}

/**
 * Keeps the composer from shrinking until released. A chat resting at its end is scrolled up if it
 * does, even only for a layout read or until the animation starts.
 */
function holdComposer(bar: HTMLElement | null, layout: ComposerLayout | null) {
  const composer = bar?.parentElement;
  if (composer && layout) composer.style.minHeight = `${layout.height}px`;
  return () => {
    if (composer) composer.style.minHeight = "";
  };
}

/** Hides the scrollbar while measuring and leaves the height at 0. */
function measureTextareaHeight(textarea: HTMLTextAreaElement, width?: number) {
  const { style } = textarea;
  style.overflowY = "hidden";
  if (width !== undefined) style.width = `${width}px`;
  style.height = "0px";
  const height = textarea.scrollHeight;
  style.overflowY = "";
  style.width = "";
  return height;
}

export function spaceBetween(
  first: Pick<DOMRect, "left" | "right">,
  second: Pick<DOMRect, "left" | "right">,
) {
  return Math.max(first.left, second.left) - Math.min(first.right, second.right);
}

function syncMirror(textarea: HTMLTextAreaElement, mirror: HTMLElement | null) {
  if (!mirror) return;
  mirror.style.direction = getComputedStyle(textarea).direction;
  mirror.style.scrollbarGutter = textarea.scrollHeight > textarea.clientHeight ? "stable" : "";
  mirror.scrollTop = textarea.scrollTop;
}

export function useComposerLayout(draft: string, hasChips: boolean, placeholder?: string) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const mirrorRef = useRef<HTMLDivElement>(null);
  const placeholderMeasureRef = useRef<HTMLSpanElement>(null);
  const [composerExpanded, setComposerExpanded] = useState(false);
  const attachButtonRef = useRef<HTMLElement>(null);
  const composerActionsRef = useRef<HTMLDivElement>(null);
  const composerBarRef = useRef<HTMLDivElement>(null);
  const composerFieldRef = useRef<HTMLDivElement>(null);
  const composerLayoutRef = useRef<ComposerLayout | null>(null);
  const previousExpandedRef = useRef(false);
  const composerAnimationsRef = useRef<Animation[]>([]);
  const expanded = composerExpanded || hasChips;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const placeholderRef = useRef(placeholder);
  placeholderRef.current = placeholder;
  const composerExpandedRef = useRef(composerExpanded);
  composerExpandedRef.current = composerExpanded;

  const fitText = useCallback(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const currentDraft = draftRef.current;
    const currentPlaceholder = placeholderRef.current;
    const bar = composerBarRef.current;
    const contentHeight = measureTextareaHeight(textarea);
    textarea.style.height = `${contentHeight}px`;
    syncMirror(textarea, mirrorRef.current);
    if (currentDraft.length === 0 && !currentPlaceholder) {
      if (composerExpandedRef.current) setComposerExpanded(false);
      return;
    }
    if (currentDraft.length > 0 && contentHeight > COMPOSER_SINGLE_LINE_MAX_PX) {
      if (!composerExpandedRef.current) setComposerExpanded(true);
      return;
    }
    // Already single-line with a draft: no need to measure collapse width or re-measure the textarea.
    if (currentDraft.length > 0 && !composerExpandedRef.current) return;
    const attach = attachButtonRef.current;
    const actions = composerActionsRef.current;
    if (!attach || !actions) return;
    const betweenControls = spaceBetween(
      attach.getBoundingClientRect(),
      actions.getBoundingClientRect(),
    );
    const fieldWidth = oneLineFieldWidthForLayout(
      bar,
      betweenControls,
      bar?.dataset.expanded === "true",
    );
    if (currentDraft.length === 0) {
      const shouldExpand = placeholderNeedsFullWidth(
        placeholderMeasureRef.current?.getBoundingClientRect().width ?? 0,
        fieldWidth,
      );
      if (shouldExpand !== composerExpandedRef.current) setComposerExpanded(shouldExpand);
      return;
    }
    // A long model label can leave no room beside the controls. In the expanded
    // layout the one-line field is at least its track minimum, so a short draft
    // can collapse back. A negative width is ignored: collapsing it would wrap
    // the text again and flip the bar.
    const collapseWidth = fieldWidth - COMPOSER_COLLAPSE_SLACK_PX;
    if (collapseWidth > 0) {
      const heightBeside = measureTextareaHeight(textarea, collapseWidth);
      textarea.style.height = `${contentHeight}px`;
      syncMirror(textarea, mirrorRef.current);
      if (heightBeside <= COMPOSER_SINGLE_LINE_MAX_PX) setComposerExpanded(false);
    }
  }, []);

  const syncHeight = useCallback(() => {
    const bar = composerBarRef.current;
    // A chip can switch the grid in this commit; keep the previous box as the animation start.
    if ((bar?.dataset.expanded === "true") === previousExpandedRef.current) {
      const layout = readComposerLayout(bar, composerFieldRef.current);
      if (layout) composerLayoutRef.current = layout;
    }
    const release = holdComposer(bar, composerLayoutRef.current);
    fitText();
    release();
  }, [fitText]);

  useLayoutEffect(() => {
    syncHeight();
  }, [draft, placeholder, syncHeight]);

  const hasPlaceholder = Boolean(placeholder);
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const targets = [
      el,
      attachButtonRef.current,
      composerActionsRef.current,
      composerBarRef.current,
      hasPlaceholder ? placeholderMeasureRef.current : null,
    ].filter((target): target is HTMLElement => target !== null);
    const widths = new Map(
      targets.map((target) => [target, target.getBoundingClientRect().width] as const),
    );
    const observer = new ResizeObserver(() => {
      let resized = false;
      for (const target of targets) {
        const width = target.getBoundingClientRect().width;
        if (width === widths.get(target)) continue;
        widths.set(target, width);
        resized = true;
      }
      if (resized) syncHeight();
    });
    for (const target of targets) observer.observe(target);
    return () => observer.disconnect();
  }, [hasPlaceholder, syncHeight]);

  useLayoutEffect(() => {
    if (previousExpandedRef.current === expanded) return;
    previousExpandedRef.current = expanded;
    const bar = composerBarRef.current;
    const field = composerFieldRef.current;
    const textarea = textareaRef.current;
    const start = composerLayoutRef.current;
    if (!bar || !field || !textarea) return;
    const release = holdComposer(bar, start);
    textarea.style.height = `${measureTextareaHeight(textarea)}px`;
    syncMirror(textarea, mirrorRef.current);
    const resting = readComposerLayout(bar, field);
    if (resting && start) resting.height = start.height + resting.barHeight - start.barHeight;
    // A send or a cleared draft snaps back; nothing is left to follow.
    if (
      !start ||
      textarea.value === "" ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      if (resting) composerLayoutRef.current = resting;
      release();
      return;
    }
    if (!resting) return release();
    composerLayoutRef.current = resting;
    // Grow from the fixed bottom edge so the controls stay put.
    const timing = COMPOSER_GROW_TIMING;
    composerAnimationsRef.current = [
      bar.animate(
        [
          { height: `${start.barHeight}px`, overflow: "hidden", borderRadius: radius(!expanded) },
          { height: `${resting.barHeight}px`, overflow: "hidden", borderRadius: radius(expanded) },
        ],
        timing,
      ),
      field.animate(
        [
          {
            transform: `translate(${start.fieldX - resting.fieldX}px, ${start.fieldY - resting.fieldY}px)`,
          },
          { transform: "none" },
        ],
        timing,
      ),
    ];
    release();
    return () => {
      const animations = composerAnimationsRef.current;
      // A chip removed mid-transition must shrink from the box on screen, not the finished target.
      if (animations.some((animation) => animation.playState === "running")) {
        const onScreen = readComposerLayout(composerBarRef.current, composerFieldRef.current);
        if (onScreen) composerLayoutRef.current = onScreen;
      }
      for (const animation of animations) animation.cancel();
      composerAnimationsRef.current = [];
    };
  }, [expanded]);
  const onTextareaScroll = useCallback(
    (event: UIEvent<HTMLTextAreaElement>) => syncMirror(event.currentTarget, mirrorRef.current),
    [],
  );
  return {
    textareaRef,
    onTextareaScroll,
    mirrorRef,
    placeholderMeasureRef,
    attachButtonRef,
    composerActionsRef,
    composerBarRef,
    composerFieldRef,
    expanded,
  };
}
