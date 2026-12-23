import { ORPCError } from "@orpc/server";
import { fetchGitHubRepo } from "@rakazo/adapters";
import type { PluginSubmissionReview } from "@rakazo/contracts";
import { PluginSubmissionReviewSchema } from "@rakazo/contracts";
import { configuredEmailProvider } from "../../email/email.js";
import {
  refreshApprovedPluginActions,
  resendPluginApprovalEmail,
  reviewPluginSubmission,
  withListedServers,
} from "../../integrations/plugin-submissions.js";
import { routerEnv } from "../../router.js";
import type { AdminCommand, AdminContext, AdminResult } from "./admin-command.js";
import { AdminCommandError } from "./admin-command.js";

/** The admin page's review, for working through a queue from the server. */
export const pluginReviewCommand: AdminCommand = {
  path: ["plugin", "review"],
  usage: "<submissionId> approve | <submissionId> reject [--no-notify] <reason...>",
  flags: ["no-notify"],
  parse: ([id, decision, ...reason], flags) => {
    const review = PluginSubmissionReviewSchema.safeParse(
      decision === "reject"
        ? {
            id,
            decision,
            reason: reason.join(" "),
            ...(flags["no-notify"] && { notify: false }),
          }
        : { id, decision },
    );
    if (!review.success || (decision === "approve" && (reason.length || flags["no-notify"]))) {
      return null;
    }
    return (context) => reviewPlugin(context, review.data);
  },
};

async function reviewPlugin(
  context: AdminContext,
  input: PluginSubmissionReview,
): Promise<AdminResult> {
  const email = configuredEmailProvider(context.env);
  try {
    const reviewed = await reviewPluginSubmission(
      {
        prisma: context.prisma,
        pluginRepoFetcher: withListedServers(context.prisma, fetchGitHubRepo),
        env: routerEnv(context.env),
        email,
        onEmailError: (error) => {
          process.stderr.write(`Decision email to the submitter failed: ${String(error)}\n`);
          process.exitCode = 1;
        },
      },
      input,
      context.signal,
    );
    await email?.drain?.();
    return {
      text: `${reviewed.id}: ${reviewed.status}`,
      json: { id: reviewed.id, status: reviewed.status },
    };
  } catch (error) {
    if (error instanceof ORPCError) throw new AdminCommandError(error.message);
    throw error;
  }
}

/** Sends an approved plugin's email again, such as after the email gains something to share. */
export const pluginResendApprovalCommand: AdminCommand = {
  path: ["plugin", "resend-approval"],
  usage: "<submissionId>",
  flags: [],
  parse: ([id, ...extra]) =>
    id && !extra.length
      ? async (context) => {
          const email = configuredEmailProvider(context.env);
          await resendPluginApprovalEmail(
            { prisma: context.prisma, env: routerEnv(context.env), email },
            id,
          );
          await email?.drain?.();
          return { text: `${id}: sent`, json: { id, sent: true } };
        }
      : null,
};

/** Backfills stored skills and public MCP tools for approved plugins missing them. */
export const pluginRefreshActionsCommand: AdminCommand = {
  path: ["plugin", "refresh-actions"],
  usage: "",
  flags: [],
  parse: (args) =>
    args.length === 0
      ? async (context) => {
          const result = await refreshApprovedPluginActions(
            {
              prisma: context.prisma,
              pluginRepoFetcher: withListedServers(context.prisma, fetchGitHubRepo),
            },
            context.signal,
          );
          return {
            text: `checked=${result.checked} updated=${result.updated} failed=${result.failed}`,
            json: result,
          };
        }
      : null,
};
