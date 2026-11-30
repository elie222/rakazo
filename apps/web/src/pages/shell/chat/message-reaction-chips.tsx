import type { MessageReaction } from "@rakazo/contracts";
import { cn } from "@rakazo/ui-web";
import { useEffect, useState } from "react";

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

function sameReactions(chips: readonly ReactionChip[], next: Reactions) {
  const live = chips.filter((chip) => chip.motion !== "exit");
  return live.length === next.size && live.every((chip) => next.get(chip.emoji) === chip.count);
}

/**
 * The reaction chips under a message. Only a change while the row is on screen moves; the first
 * render, and any chip that is already there, is still. With reduced motion every chip simply
 * appears or disappears.
 */
export function MessageReactionChips({
  reactions,
  align,
}: {
  reactions: Reactions | undefined;
  align: "start" | "end";
}) {
  const next: Reactions = reactions ?? new Map();
  const [chips, setChips] = useState<ReactionChip[]>(() =>
    [...next].map(([emoji, count]) => ({ emoji, count, motion: "still", bumps: 0 })),
  );
  // Derived during render, so a new chip's first paint already carries its animation.
  if (!sameReactions(chips, next)) setChips(advanceChips(chips, next));
  const leaving = chips.some((chip) => chip.motion === "exit");
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(
      () => setChips((current) => current.filter((chip) => chip.motion !== "exit")),
      REACTION_CHIP_EXIT_MS,
    );
    return () => clearTimeout(timer);
  }, [leaving]);

  if (chips.length === 0) return null;
  return (
    <div
      data-testid="message-reactions"
      className={cn("mt-1 flex flex-wrap gap-1", align === "end" && "justify-end")}
    >
      {chips.map((chip) => (
        <span
          key={`${chip.emoji}:${chip.bumps}`}
          data-motion={chip.motion}
          aria-hidden={chip.motion === "exit" || undefined}
          className={cn(
            "rounded-full border border-border bg-muted px-2 py-0.5 text-label",
            chip.motion === "enter" &&
              "animate-in fade-in-0 zoom-in-50 duration-200 ease-out motion-reduce:animate-none",
            chip.motion === "bump" && "motion-safe:animate-[rk-reaction-bump_200ms_ease-out]",
            chip.motion === "exit" &&
              "animate-out fade-out-0 zoom-out-50 fill-mode-forwards duration-150 ease-in motion-reduce:hidden",
          )}
        >
          {chip.emoji}
          {chip.count > 1 ? ` ${chip.count}` : ""}
        </span>
      ))}
    </div>
  );
}
