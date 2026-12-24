import * as z from "zod";

/**
 * A tool a Space can allow: an app by its slug, so each member connects their own account of
 * it, or one MCP server or installed capability by its id.
 */
const SpaceToolKindSchema = z.enum(["app", "mcp", "capability"]);
export type SpaceToolKind = z.infer<typeof SpaceToolKindSchema>;

const SpaceToolKeySchema = z
  .string()
  .max(240)
  .regex(/^(app|mcp|capability):\S+$/);

/** The most tools a Space may allow by name. */
export const SPACE_ALLOWED_TOOLS_MAX = 5000;

/**
 * What a bot may do for someone who addresses it by voice during a meeting. Anyone in the
 * meeting can speak, so each is off until the Space's owner turns it on.
 */
export const MEETING_ACTIONS = [
  "read_calendar",
  "create_calendar_event",
  "web_search",
  "recall_memory",
  "send_email",
] as const;
const MeetingActionSchema = z.enum(MEETING_ACTIONS);
export type MeetingAction = z.infer<typeof MeetingActionSchema>;

export const SpacePolicySchema = z.object({
  /** Every bot in the Space runs this model; null leaves each bot its own. */
  model: z
    .object({ provider: z.string().trim().min(1).max(100), modelId: z.string().min(1).max(300) })
    .nullable(),
  /** Whether members who don't own the Space may create bots in it. */
  membersCreateBots: z.boolean(),
  /** Null allows every tool; otherwise runs use only these and members connect nothing else. */
  allowedTools: z.array(SpaceToolKeySchema).max(SPACE_ALLOWED_TOOLS_MAX).nullable(),
  /** What bots may do when addressed by voice in a meeting; none beyond a spoken reply by default. */
  meetingActions: z.array(MeetingActionSchema).max(MEETING_ACTIONS.length).default([]),
});
export type SpacePolicy = z.infer<typeof SpacePolicySchema>;

export const SpacePolicyViewSchema = SpacePolicySchema.extend({
  /**
   * Whether this member owns the Space, which lets them change the policy. A tool they connect
   * while tools are limited joins the allowed ones.
   */
  canEdit: z.boolean(),
  /** For an owner, the tools they can see, plus any already allowed. */
  tools: z
    .array(z.object({ key: SpaceToolKeySchema, kind: SpaceToolKindSchema, name: z.string() }))
    .optional(),
});
export type SpacePolicyView = z.infer<typeof SpacePolicyViewSchema>;

export const NO_SPACE_POLICY: SpacePolicy = {
  model: null,
  membersCreateBots: true,
  allowedTools: null,
  meetingActions: [],
};

export function spaceToolKey(kind: SpaceToolKind, id: string): string {
  return `${kind}:${kind === "app" ? id.trim().toLowerCase() : id}`;
}

/** A saved key in the form `spaceToolKey` builds, so an app matches whatever case it was sent in. */
export function canonicalSpaceToolKey(key: string): string {
  const kind = SpaceToolKindSchema.parse(key.slice(0, key.indexOf(":")));
  return spaceToolKey(kind, key.slice(kind.length + 1));
}

/** Whether a tool known by any of `keys` may be used; every tool may when nothing is listed. */
export function spaceToolAllowed(allowedTools: readonly string[] | null, keys: string[]): boolean {
  return !allowedTools || keys.some((key) => allowedTools.includes(key));
}

/** The ids of one kind among the allowed tools, for a database filter. */
export function allowedSpaceToolIds(
  allowedTools: readonly string[],
  kind: SpaceToolKind,
): string[] {
  const prefix = `${kind}:`;
  return allowedTools
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length));
}

/** What a Space's policy keeps this member from doing; an owner is held only to its model. */
export function memberLimits(view: SpacePolicyView | null | undefined) {
  const member = view ? !view.canEdit : false;
  return {
    model: view?.model ?? null,
    botsLocked: member && !view?.membersCreateBots,
    toolsLimited: member && view?.allowedTools != null,
  };
}
