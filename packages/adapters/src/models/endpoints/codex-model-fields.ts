/** Pin the model list format for both account and compatible Responses catalogs. */
export const CODEX_CLIENT_VERSION = "0.177.1";
const MAX_CODEX_LIST_ITEMS = 32;
const MAX_REASONING_LEVELS = 16;
export const INVALID = Symbol("invalid-codex-catalog");

/** Omitted or null modalities are unknown. A present list is an explicit yes or no. */
export function parseSupportsImages(value: unknown): boolean | undefined | typeof INVALID {
  if (value === undefined || value === null) return undefined;
  return stringListContains(value, "image");
}

export function stringListContains(value: unknown, expected: string): boolean | typeof INVALID {
  if (value === undefined || value === null) return false;
  if (!Array.isArray(value) || value.length > MAX_CODEX_LIST_ITEMS) return INVALID;
  let found = false;
  for (const entry of value) {
    if (typeof entry !== "string") return INVALID;
    if (entry === expected) found = true;
  }
  return found;
}

export function parseReasoningEfforts(value: unknown): string[] | typeof INVALID {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_REASONING_LEVELS) return INVALID;
  const efforts: string[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") return INVALID;
    const effort = (entry as Record<string, unknown>).effort;
    if (typeof effort !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(effort)) return INVALID;
    efforts.push(effort);
  }
  return efforts;
}
