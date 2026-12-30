import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { MessageReaction } from "@rakazo/contracts";
import { cn } from "@rakazo/ui-web";
import { memo, useCallback, useLayoutEffect, useRef, useState } from "react";

/** How long a removed chip stays mounted for its exit; the exit animation lasts the same. */
export const REACTION_CHIP_EXIT_MS = 150;

export type ReactionChip = {
  emoji: MessageReaction;
  count: number;
  /** What the chip does when it first renders in this state: nothing, pop in, bump or leave. */
  motion: "still" | "enter" | "bump" | "exit";
  /** Changes with every bump, so a second bump restarts the animation. */
  bumps: number;
};

type Reactions = ReadonlyMap<MessageReaction, number>;

/**
 * The chips after `next` replaces the reactions the row showed: new emoji enter, a changed count
 * bumps, a missing emoji stays as an exiting chip at its old position. A row's first chips (a chat
 * that opens, a message that scrolls into view) are `still`.
 */
export function advanceChips(chips: readonly ReactionChip[], next: Reactions): ReactionChip[] {
  const previous = new Map(chips.map((chip) => [chip.emoji, chip]));
  const result: ReactionChip[] = [];
  for (const chip of chips) {
    const count = next.get(chip.emoji);
    if (count === undefined) {
      result.push(chip.motion === "exit" ? chip : { ...chip, motion: "exit" });
    } else if (chip.motion === "exit") {
      result.push({ emoji: chip.emoji, count, motion: "enter", bumps: chip.bumps });
    } else if (count !== chip.count) {
      result.push({ emoji: chip.emoji, count, motion: "bump", bumps: chip.bumps + 1 });
    } else {
      result.push(chip);
    }
  }
  for (const [emoji, count] of next) {
    if (!previous.has(emoji)) result.push({ emoji, count, motion: "enter", bumps: 0 });
  }
  return result;
}

type ChipBox = { left: number; top: number; width: number; height: number };

/** The box of every chip in the row that is still in the flow, by emoji. */
function chipBoxes(row: HTMLElement | null): Map<string, ChipBox> {
  const boxes = new Map<string, ChipBox>();
  for (const node of row?.querySelectorAll<HTMLElement>("[data-emoji]") ?? []) {
    if (node.style.position === "absolute") continue;
    boxes.set(node.dataset.emoji ?? "", {
      left: node.offsetLeft,
      top: node.offsetTop,
      width: node.offsetWidth,
      height: node.offsetHeight,
    });
  }
  return boxes;
}

function sameReactions(chips: readonly ReactionChip[], next: Reactions) {
  const live = chips.filter((chip) => chip.motion !== "exit");
  return live.length === next.size && live.every((chip) => next.get(chip.emoji) === chip.count);
}

/**
 * The reaction chips under a message. Only a change while the row is on screen moves; the first
 * render, and any chip that is already there, is still. With reduced motion every chip simply
 * appears or disappears.
 */
const EMPTY_REACTIONS: Reactions = new Map();

export const MessageReactionChips = memo(function MessageReactionChips({
  reactions,
  align,
}: {
  reactions: Reactions | undefined;
  align: "start" | "end";
}) {
  const next: Reactions = reactions ?? EMPTY_REACTIONS;
  const [chips, setChips] = useState<ReactionChip[]>(() =>
    [...next].map(([emoji, count]) => ({ emoji, count, motion: "still", bumps: 0 })),
  );
  const rowRef = useRef<HTMLDivElement>(null);
  // Where each chip is painted just before a change. A chip leaves from there, and not from where
  // the same change pushes it (a sibling whose count gets a digit wider).
  const [painted, setPainted] = useState<ReadonlyMap<string, ChipBox>>(new Map());
  // Derived during render, so a new chip's first paint already carries its animation.
  if (!sameReactions(chips, next)) {
    setChips(advanceChips(chips, next));
    setPainted(chipBoxes(rowRef.current));
  }
  const removeChip = useCallback(
    (emoji: MessageReaction) =>
      setChips((current) =>
        current.filter((chip) => !(chip.emoji === emoji && chip.motion === "exit")),
      ),
    [],
  );

  // Before paint, every leaving chip is pinned where it was, so the row reflows without it and
  // its siblings take their place at once.
  useLayoutEffect(() => {
    const row = rowRef.current;
    const now = chipBoxes(row);
    for (const node of row?.querySelectorAll<HTMLElement>('[data-motion="exit"]') ?? []) {
      if (node.style.position === "absolute") continue;
      const box = painted.get(node.dataset.emoji ?? "") ?? now.get(node.dataset.emoji ?? "");
      if (!box) continue;
      Object.assign(node.style, {
        position: "absolute",
        left: `${box.left}px`,
        top: `${box.top}px`,
        width: `${box.width}px`,
        height: `${box.height}px`,
      });
    }
  }, [chips, painted]);

  if (chips.length === 0) return null;
  // The margin follows the live chips, so nothing below moves when the last exiting chip unmounts;
  // with only exiting chips left, `top-1` keeps them where they were painted.
  const hasLive = chips.some((chip) => chip.motion !== "exit");
  return (
    <div
      ref={rowRef}
      data-testid="message-reactions"
      className={cn(
        "relative flex flex-wrap gap-1",
        hasLive ? "mt-1" : "top-1",
        align === "end" && "justify-end",
      )}
    >
      {chips.map((chip) => (
        <ReactionChipView key={`${chip.emoji}:${chip.bumps}`} chip={chip} onExited={removeChip} />
      ))}
    </div>
  );
});

/**
 * One chip. An exiting chip fades out of the flow (its row pins it) and unmounts on its own
 * deadline.
 */
function ReactionChipView({
  chip,
  onExited,
}: {
  chip: ReactionChip;
  onExited: (emoji: MessageReaction) => void;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const exiting = chip.motion === "exit";
  useLayoutEffect(() => {
    const node = ref.current;
    if (!exiting || !node) return;
    // Re-added while leaving: the same node goes back into the flow.
    return () => node.removeAttribute("style");
  }, [exiting]);
  useTimeout(() => onExited(chip.emoji), exiting ? REACTION_CHIP_EXIT_MS : null);

  return (
    <span
      ref={ref}
      data-emoji={chip.emoji}
      data-motion={chip.motion}
      aria-hidden={exiting || undefined}
      className={cn(
        "rounded-full border border-border bg-muted px-2 py-0.5 text-label",
        chip.motion === "enter" &&
          "animate-in fade-in-0 zoom-in-50 duration-200 ease-out motion-reduce:animate-none",
        chip.motion === "bump" && "motion-safe:animate-[rk-reaction-bump_200ms_ease-out]",
        exiting &&
          "animate-out fade-out-0 zoom-out-50 fill-mode-forwards duration-150 ease-in motion-reduce:hidden",
      )}
    >
      {chip.emoji}
      {chip.count > 1 ? ` ${chip.count}` : ""}
    </span>
  );
}
