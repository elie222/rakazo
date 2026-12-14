// @vitest-environment jsdom

import type { MessageReaction } from "@autobots/contracts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactionChip } from "./message-reaction-chips";
import {
  advanceChips,
  MessageReactionChips,
  REACTION_CHIP_EXIT_MS,
} from "./message-reaction-chips";

const reactions = (...entries: [MessageReaction, number][]) => new Map(entries);

describe("advanceChips", () => {
  const still = (emoji: MessageReaction, count: number): ReactionChip => ({
    emoji,
    count,
    motion: "still",
    bumps: 0,
  });

  it("enters a new emoji, bumps a changed count and exits a removed emoji in place", () => {
    const next = advanceChips(
      [still("👍", 1), still("❤️", 1), still("🎉", 1)],
      reactions(["👍", 1], ["❤️", 2], ["😂", 1]),
    );
    expect(next.map((chip) => [chip.emoji, chip.count, chip.motion])).toEqual([
      ["👍", 1, "still"],
      ["❤️", 2, "bump"],
      ["🎉", 1, "exit"],
      ["😂", 1, "enter"],
    ]);
  });

  it("restarts the bump on a second change", () => {
    const first = advanceChips([still("👍", 1)], reactions(["👍", 2]));
    const second = advanceChips(first, reactions(["👍", 3]));
    expect(second[0]?.bumps).toBe(2);
  });
});

describe("MessageReactionChips", () => {
  let root: Root;
  let container: HTMLDivElement;

  const render = (value: Map<MessageReaction, number> | undefined) =>
    act(() => root.render(<MessageReactionChips reactions={value} align="start" />));
  const chips = () =>
    [...container.querySelectorAll("[data-motion]")].map((chip) => [
      chip.textContent,
      chip.getAttribute("data-motion"),
    ]);

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it("holds still for chips that are there when the row first renders", async () => {
    await render(reactions(["👍", 2], ["❤️", 1]));
    expect(chips()).toEqual([
      ["👍 2", "still"],
      ["❤️", "still"],
    ]);
  });

  it("pops a chip that arrives, bumps a count change and removes an exited chip", async () => {
    await render(undefined);
    expect(container.querySelector('[data-testid="message-reactions"]')).toBeNull();

    await render(reactions(["👍", 1]));
    expect(chips()).toEqual([["👍", "enter"]]);
    expect(container.querySelector("[data-motion]")?.className).toContain("animate-in");

    await render(reactions(["👍", 2]));
    expect(chips()).toEqual([["👍 2", "bump"]]);

    await render(undefined);
    expect(chips()).toEqual([["👍 2", "exit"]]);
    expect(container.querySelector("[data-motion]")?.className).toContain("animate-out");
    expect(container.querySelector("[data-motion]")?.className).toContain("motion-reduce:hidden");

    await act(async () => vi.advanceTimersByTime(REACTION_CHIP_EXIT_MS));
    expect(container.querySelector('[data-testid="message-reactions"]')).toBeNull();
  });

  it("runs every animation under motion-safe only", async () => {
    await render(reactions(["👍", 1]));
    await render(reactions(["👍", 2]));
    expect(container.querySelector("[data-motion]")?.className).toContain(
      "motion-safe:animate-[rk-reaction-bump",
    );
    await render(reactions(["👍", 2], ["🎉", 1]));
    expect(container.querySelector('[data-motion="enter"]')?.className).toContain(
      "motion-reduce:animate-none",
    );
  });

  it("gives each exiting chip its own full exit", async () => {
    await render(reactions(["👍", 1], ["🎉", 1], ["❤️", 1]));
    await render(reactions(["🎉", 1], ["❤️", 1]));
    await act(async () => vi.advanceTimersByTime(100));
    await render(reactions(["❤️", 1]));
    await act(async () => vi.advanceTimersByTime(50));
    expect(chips()).toEqual([
      ["🎉", "exit"],
      ["❤️", "still"],
    ]);
    await act(async () => vi.advanceTimersByTime(100));
    expect(chips()).toEqual([["❤️", "still"]]);
  });

  it("keeps one chip when an emoji comes back while it is leaving", async () => {
    await render(reactions(["👍", 1]));
    await render(undefined);
    await act(async () => vi.advanceTimersByTime(100));
    await render(reactions(["👍", 1]));
    expect(chips()).toEqual([["👍", "enter"]]);
    expect(container.querySelector("[data-motion]")?.getAttribute("style")).toBeNull();
    await act(async () => vi.advanceTimersByTime(500));
    expect(chips()).toEqual([["👍", "enter"]]);
  });

  it("pins an exiting chip out of the flow and keeps the row's margin off it", async () => {
    await render(reactions(["👍", 1]));
    const row = () => container.querySelector('[data-testid="message-reactions"]');
    expect(row()?.className).toContain("mt-1");
    await render(undefined);
    expect(container.querySelector<HTMLElement>("[data-motion]")?.style.position).toBe("absolute");
    expect(row()?.className).not.toContain("mt-1");
    expect(row()?.className).toContain("top-1");
  });

  it("lets a chip leave from where it was painted, not from where the same change pushes it", async () => {
    // A leaving chip reads 55 once the change has moved it; it was painted at 40.
    const offsetLeft = vi.spyOn(HTMLElement.prototype, "offsetLeft", "get");
    offsetLeft.mockImplementation(function (this: HTMLElement) {
      return this.dataset.motion === "exit" ? 55 : 40;
    });
    await render(reactions(["👍", 1], ["❤️", 1]));
    await render(reactions(["❤️", 2]));
    expect(container.querySelector<HTMLElement>('[data-motion="exit"]')?.style.left).toBe("40px");
    offsetLeft.mockRestore();
  });

  it("leaves no timer behind when the row unmounts during an exit", async () => {
    await render(reactions(["👍", 1]));
    await render(undefined);
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => root.render(<div />));
    expect(vi.getTimerCount()).toBe(0);
  });
});
