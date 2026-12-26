import * as z from "zod";
import { Id } from "../ids.js";
import { SettingsScopeSchema } from "../settings-scope.js";

export const EffectiveApprovalTargetSchema = z.object({ scope: SettingsScopeSchema, spaceId: Id });
export type EffectiveApprovalTarget = z.infer<typeof EffectiveApprovalTargetSchema>;
/** The account's or Space's rules, or the member's own rules for one bot. */
export const ApprovalRuleScopeSchema = z.union([SettingsScopeSchema, z.object({ botId: Id })]);
export type ApprovalRuleScope = z.infer<typeof ApprovalRuleScopeSchema>;
export const APPROVAL_RULES_CHANGED = "APPROVAL_RULES_CHANGED";

export const ActionApprovalRuleSchema = z.object({
  id: Id,
  effect: z.enum(["always_allow", "require_approval", "deny"]),
  matchKind: z.enum(["tool", "connector", "category", "site", "connection_tool", "command"]),
  matchValue: z.string(),
  createdAt: z.string(),
});
export type ActionApprovalRule = z.infer<typeof ActionApprovalRuleSchema>;

export const ALWAYS_ALLOW_BATCH_LABEL = "Always allow these tools";
export const ALWAYS_ALLOW_COMMANDS_LABEL = "Always allow these commands";
const COMMAND_RULE_VALUE_PATTERN = /^[a-z0-9._-]+(?: [a-z0-9._-]+)?$/;

export function isValidCommandRuleValue(value: string): boolean {
  const normalized = value.trim().toLowerCase().replace(/\s+/g, " ");
  return COMMAND_RULE_VALUE_PATTERN.test(normalized);
}
/** A site rule with this value covers every site. */
export const ANY_SITE_RULE_VALUE = "*";
/** The approval answer that saves an Always allow rule for every site. */
export const ALLOW_ANY_SITE_ANSWER = "always_any_site";

export const ConnectionToolPath = z
  .string()
  .min(1)
  .max(512)
  .refine((path) => !/[\p{Cc}\p{Cf}]/u.test(path));
const ConnectionToolId = Id.max(128);
const ConnectionToolName = z.string().min(1).max(160);
/** A stored effect distinguishes verified connection actions from free-form batch names. */
export const ScopedBatchAction = z.object({
  connectionId: ConnectionToolId,
  connectionRevision: z.number().int().nonnegative().optional(),
  path: ConnectionToolPath,
  connectionName: ConnectionToolName,
});
export type ScopedBatchAction = z.infer<typeof ScopedBatchAction>;

const CONNECTION_TOOL_PREFIX = "connection-tool:";

export function connectionToolRuleValue({
  connectionId,
  path,
  connectionName,
  connectionRevision,
}: ScopedBatchAction): string {
  return (
    CONNECTION_TOOL_PREFIX +
    JSON.stringify({ connectionId, path, connectionName, connectionRevision })
  );
}

export function parseConnectionToolRuleValue(value: string) {
  if (!value.startsWith(CONNECTION_TOOL_PREFIX)) return undefined;
  try {
    const result = ScopedBatchAction.safeParse(
      JSON.parse(value.slice(CONNECTION_TOOL_PREFIX.length)),
    );
    return result.success ? result.data : undefined;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

/** How much a space asks before acting; see VISION.md. */
export const ApprovalModeSchema = z.enum(["never", "auto", "ask"]);
export type ApprovalMode = z.infer<typeof ApprovalModeSchema>;

export const ActionAutoReviewSettingsSchema = z.object({
  mode: ApprovalModeSchema,
  /** Approval mode for routines, webhooks, tickets, and messages from others. */
  awayMode: ApprovalModeSchema.optional(),
  /** The stored form of `mode`, kept for clients that predate it. */
  enabled: z.boolean(),
  checkerAvailable: z.boolean(),
  skipApprovals: z.boolean(),
});
export type ActionAutoReviewSettings = z.infer<typeof ActionAutoReviewSettingsSchema>;
