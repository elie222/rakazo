/** Pin the model list format for both account and compatible Responses catalogs. */
export const CODEX_CLIENT_VERSION = "0.180.0";
const MAX_CODEX_LIST_ITEMS = 32;
const MAX_REASONING_LEVELS = 16;
export const INVALID = Symbol("invalid-codex-catalog");

export type CyberAccessProgram = "standard" | "daybreak_blue" | "daybreak_red";

const KNOWN_CYBER_ACCESS_PROGRAMS = new Set<string>(["standard", "daybreak_blue", "daybreak_red"]);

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

/**
 * Parse `available_access_programs` from a Codex catalog entry.
 * Unknown future program strings are ignored rather than failing the whole catalog.
 */
export function parseCyberAccessPrograms(
  value: unknown,
): CyberAccessProgram[] | undefined | typeof INVALID {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) return INVALID;
  const cyber = (value as Record<string, unknown>).cyber;
  if (cyber === undefined || cyber === null) return undefined;
  if (!Array.isArray(cyber) || cyber.length > MAX_CODEX_LIST_ITEMS) return INVALID;
  const programs: CyberAccessProgram[] = [];
  for (const entry of cyber) {
    if (typeof entry !== "string") return INVALID;
    if (KNOWN_CYBER_ACCESS_PROGRAMS.has(entry) && !programs.includes(entry as CyberAccessProgram)) {
      programs.push(entry as CyberAccessProgram);
    }
  }
  return programs;
}

/** Preferred Daybreak program advertised for a model, matching Codex CLI precedence. */
function preferredDaybreakProgram(
  programs: readonly CyberAccessProgram[] | undefined,
): "daybreak_blue" | "daybreak_red" | undefined {
  if (!programs) return undefined;
  if (programs.includes("daybreak_blue")) return "daybreak_blue";
  if (programs.includes("daybreak_red")) return "daybreak_red";
  return undefined;
}

/** Whether a model offers both Standard and Daybreak so a user toggle makes a difference. */
export function supportsOptionalDaybreak(
  programs: readonly CyberAccessProgram[] | undefined,
): boolean {
  return Boolean(programs?.includes("standard") && preferredDaybreakProgram(programs));
}

/**
 * Resolve the `access_programs.cyber` wire value for a Codex model turn:
 * - Daybreak-only models (no `standard` option) always send their Daybreak program.
 * - Dual-mode models send Daybreak when the connection's Daybreak toggle is enabled.
 * - Unknown / omitted metadata leaves `access_programs` unset.
 */
export function resolveCodexCyberAccessProgram(
  programs: readonly CyberAccessProgram[] | undefined,
  daybreakEnabled: boolean,
): CyberAccessProgram | undefined {
  if (!programs?.length) return undefined;
  const daybreak = preferredDaybreakProgram(programs);
  if (!daybreak) return undefined;
  const requiresDaybreak = !programs.includes("standard");
  if (requiresDaybreak || daybreakEnabled) return daybreak;
  return undefined;
}
