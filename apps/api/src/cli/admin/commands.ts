import { parseArgs } from "node:util";
import { accessGrantCommand } from "./access-grant.js";
import { messagingAccessCommand, serverAdminCommand } from "./account-access.js";
import { accountDeleteCommand } from "./account-delete.js";
import { accountPasswordResetCommand } from "./account-password-reset.js";
import type { AdminCommand, AdminContext, AdminResult } from "./admin-command.js";
import { billingAnalyticsBackfillCommand } from "./billing-analytics-backfill.js";
import { billingCancelCommand, billingRefundCommand } from "./billing-commands.js";
import { botWebhookKeyCommand } from "./bot-webhook-key.js";
import { computerDeleteCommand } from "./computer-delete.js";
import { creditsGrantCommand } from "./credits-grant.js";
import {
  messagingEnableCommand,
  messagingPauseCommand,
  messagingRemoveCommand,
  messagingSetCommand,
  messagingStatusCommand,
} from "./messaging-commands.js";
import { modelCreditRequeueCommand } from "./model-credit-requeue.js";
import {
  pluginRefreshActionsCommand,
  pluginResendApprovalCommand,
  pluginReviewCommand,
} from "./plugin-review.js";
import { signupSurveyAnalyticsBackfillCommand } from "./signup-survey-analytics-backfill.js";
import { spacePauseCommand, spaceResumeCommand, spaceStatusCommand } from "./space-pause.js";
import { trialCardBackfillCommand } from "./trial-card-backfill.js";
import { webhooksCheckCommand, webhooksUnpublishCommand } from "./webhooks-commands.js";

const ADMIN_COMMANDS: readonly AdminCommand[] = [
  accessGrantCommand,
  accountDeleteCommand,
  accountPasswordResetCommand,
  billingAnalyticsBackfillCommand,
  trialCardBackfillCommand,
  billingCancelCommand,
  billingRefundCommand,
  botWebhookKeyCommand,
  computerDeleteCommand,
  creditsGrantCommand,
  messagingAccessCommand,
  messagingEnableCommand,
  messagingPauseCommand,
  messagingRemoveCommand,
  messagingSetCommand,
  messagingStatusCommand,
  modelCreditRequeueCommand,
  pluginRefreshActionsCommand,
  pluginResendApprovalCommand,
  pluginReviewCommand,
  serverAdminCommand,
  signupSurveyAnalyticsBackfillCommand,
  spacePauseCommand,
  spaceResumeCommand,
  spaceStatusCommand,
  webhooksCheckCommand,
  webhooksUnpublishCommand,
];

export const ADMIN_USAGE = `Usage: admin.js <command> [--json]\n${ADMIN_COMMANDS.map(
  (command) => `  ${[...command.path, command.usage].filter(Boolean).join(" ")}`,
).join("\n")}\n`;

type AdminInvocation = {
  json: boolean;
  run: (context: AdminContext) => Promise<AdminResult>;
};

/** The command and run these arguments ask for, or null when they match none. */
export function parseAdminArgs(argv: readonly string[]): AdminInvocation | null {
  const words = argv.filter((arg) => !arg.startsWith("-"));
  const command = ADMIN_COMMANDS.find((candidate) =>
    candidate.path.every((word, index) => words[index] === word),
  );
  if (!command) return null;
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: Object.fromEntries(
        ["json", ...command.flags].map((flag) => [flag, { type: "boolean" as const }]),
      ),
    });
  } catch {
    return null;
  }
  const flags = Object.fromEntries(
    Object.entries(parsed.values).map(([name, value]) => [name, value === true]),
  );
  const run = command.parse(parsed.positionals.slice(command.path.length), flags);
  return run ? { json: flags.json === true, run } : null;
}

export function formatAdminResult(result: AdminResult, json: boolean): string {
  return json ? `${JSON.stringify(result.json)}\n` : `${result.text}\n`;
}
