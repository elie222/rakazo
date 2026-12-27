import { findShownText } from "@rakazo/core";
import type { MobileMessage } from "../api/mobile-types";

/** A code fence, or the line under a table's head. */
const TABLE_OR_CODE = /^[ \t>]*(?:`{3}|~{3}|(?:\|[ \t]*)?:?-+:?[ \t]*\|)/m;

/**
 * How far down its text a message first holds the words, from 0 to 1. A table, code or a card has
 * a height its text does not tell, so such a message opens at its top.
 */
export function matchDepth(message: MobileMessage, words: string): number {
  const measurable = message.blocks.every(
    (block) => block.kind === "text" && !TABLE_OR_CODE.test(block.text),
  );
  const match = measurable ? findShownText(message, words) : undefined;
  return match ? match.index / match.text.length : 0;
}

/**
 * Keeps a search hit scrolled to its message.
 *
 * The pinned page starts at the older rows above the match. The first layout
 * pass often reports y=0, and paging (#1214) then changes the content size,
 * which puts the scroll back on those older rows. Hold the measured offset and
 * reapply it until the reader drags.
 */
export class ThreadJumpAnchor {
  private targetId: string | null = null;
  private layoutY: number | null = null;
  private height = 0;
  private clearance = 0;
  /** How far down the target's text the match is, from 0 to 1. */
  depth = 0;

  begin(messageId: string | null, depth = 0): void {
    this.targetId = messageId;
    this.depth = depth;
    this.layoutY = null;
    this.clearance = 0;
  }

  release(): void {
    this.begin(null);
  }

  holds(): boolean {
    return this.targetId != null;
  }

  onMessageLayout(
    messageId: string,
    layoutY: number,
    index: number,
    headerClearance: number,
    height = 0,
  ): number | null {
    if (this.targetId !== messageId) return null;
    // A later row at y=0 has not been stacked yet; scrolling there shows an older reply.
    if (layoutY <= 0 && index > 0) return this.align(headerClearance);
    this.layoutY = layoutY;
    this.height = height;
    return this.align(headerClearance);
  }

  /**
   * Hold paging only while the matched row will be drawn and has no offset yet.
   * A hit that never renders (a dismissed card, for example) must not block
   * newer pages.
   */
  blocksPaging(targetDrawn: boolean, headerClearance: number): boolean {
    return this.holds() && this.align(headerClearance) == null && targetDrawn;
  }

  /**
   * Offset for the current measurement, using the latest header clearance. In a message taller than
   * the room for it, the match may be far below the message's top.
   */
  align(headerClearance: number, room = Infinity): number | null {
    if (this.targetId == null || this.layoutY == null) return null;
    this.clearance = headerClearance;
    const into = this.height > room ? Math.max(0, this.depth * this.height - room / 3) : 0;
    return Math.max(0, this.layoutY + into - this.clearance);
  }
}
