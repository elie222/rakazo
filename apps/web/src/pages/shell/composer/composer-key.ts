import { resolveMentionPickerKey } from "@rakazo/core";
import type { KeyboardEvent } from "react";

export function composerKey(
  event: KeyboardEvent,
  enterToSend: boolean,
  optionCount = 0,
  highlightedIndex = 0,
) {
  return resolveMentionPickerKey({
    key: event.key,
    shiftKey: event.shiftKey,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    altKey: event.altKey,
    enterToSend,
    isComposing: event.nativeEvent.isComposing || event.keyCode === 229,
    optionCount,
    highlightedIndex,
  });
}
