/** Model-facing refusal strings and guidance for the structured `remember` tool. */

export const REMEMBER_AMBIGUOUS_OLD_TEXT_ERROR =
  "old_text matches more than one entry. Use id or quote more of the entry.";

export const REMEMBER_UNKNOWN_OLD_TEXT_ERROR =
  "No entry matches old_text. Use id from memory or call search_memory to inspect entries.";

export function rememberOperationPrefix(index: number, total: number): string {
  return total > 1 ? `Operation ${index + 1}: ` : "";
}

export function rememberAddMissingContentError(prefix: string): string {
  return `${prefix}add needs content. Nothing was saved.`;
}

export function rememberUnknownIdError(prefix: string, id: string): string {
  return `${prefix}No entry with id "${id}". Call search_memory first. Nothing was saved.`;
}

export function rememberOldTextFailureError(prefix: string, detail: string): string {
  return `${prefix}${detail} Nothing was saved.`;
}

export function rememberMissingTargetError(prefix: string, action: "replace" | "remove"): string {
  return `${prefix}${action} needs id or old_text. Nothing was saved.`;
}

export function rememberEntryNotSeenError(prefix: string, shortId: string): string {
  return `${prefix}Entry ${shortId} is not in current context. Call search_memory first before modifying or removing it. Nothing was saved.`;
}

export function rememberSharedOwnershipError(prefix: string, shortId: string): string {
  return `${prefix}Cannot modify shared entry ${shortId}: it was written by another bot. Nothing was saved.`;
}

export function rememberReplaceMissingContentError(prefix: string): string {
  return `${prefix}replace needs content. Use remove to drop an entry. Nothing was saved.`;
}

export function rememberCriticalOverflowError(docPath: string, effectiveCap: number): string {
  return `${docPath} critical entries exceed the ${effectiveCap}-byte hot memory limit; remove, merge, or lower the importance of entries in the same remember call. Nothing was saved.`;
}
