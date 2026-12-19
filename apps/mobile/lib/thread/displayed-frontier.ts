import { newestMessageSeq, threadWindowMessages } from "@rakazo/core";
import type { MobileMessage } from "../api/mobile-types";

export function displayedFrontierSeq(
  messages: readonly MobileMessage[],
  newerCursor: number | null,
): number | undefined {
  return newestMessageSeq(threadWindowMessages(messages, newerCursor)) ?? undefined;
}
