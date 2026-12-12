import { threadWindowMessages } from "@rakazo/core";
import type { MobileMessage } from "../api/mobile-types";

/**
 * Highest sequence actually rendered for the current transcript window.
 *
 * A pinned/search window keeps the live tail in the backing snapshot but the list hides messages
 * past `newerCursor`; acknowledging the snapshot-wide max would mark those hidden replies read
 * (rakazo#8449 review). `newerCursor === null` means the whole transcript is on screen.
 *
 * Live event projections can be merged into the snapshot with `progress:`/`subagent:` ids and a
 * sequence from the separate event counter; those are not message-space sequences and must never
 * set the read cap. The core window filter only excludes them when a cursor is set, so guard here
 * for the open-tail case too.
 */
export function displayedFrontierSeq(
  messages: readonly MobileMessage[],
  newerCursor: number | null,
): number | undefined {
  const durable = messages.filter(
    (message) => !message.id.startsWith("progress:") && !message.id.startsWith("subagent:"),
  );
  let max: number | undefined;
  for (const message of threadWindowMessages(durable, newerCursor)) {
    if (typeof message.seq === "number") {
      max = max === undefined ? message.seq : Math.max(max, message.seq);
    }
  }
  return max;
}
