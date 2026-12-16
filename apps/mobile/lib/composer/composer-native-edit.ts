import type {
  ComposerMentionBinding,
  ComposerMentionQuery,
  ComposerMentionRange,
} from "@rakazo/core";

export type NativeEdit = {
  beforeText: string;
  afterText: string;
  bindings: ComposerMentionBinding[];
  beforeSelections: ComposerMentionRange[];
  /** Start of the mention that was selected when the edit began. */
  selectedMention: number | null;
};

export function samePickerQuery(
  first: ComposerMentionQuery | null,
  second: ComposerMentionQuery | null,
) {
  return (
    first?.start === second?.start && first?.end === second?.end && first?.query === second?.query
  );
}

/** Infer the end of the changed span when a native text change arrives before its selection event. */
export function inferredEditCaret(previous: string, next: string): number {
  let prefix = 0;
  while (prefix < previous.length && prefix < next.length && previous[prefix] === next[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < previous.length - prefix &&
    suffix < next.length - prefix &&
    previous[previous.length - suffix - 1] === next[next.length - suffix - 1]
  ) {
    suffix += 1;
  }
  return next.length - suffix;
}
