import { ORPCError } from "@orpc/server";
import { fetchGitHubRepo } from "@rakazo/adapters";
import type { PluginSubmissionReview } from "@rakazo/contracts";
import { PluginSubmissionReviewSchema } from "@rakazo/contracts";
import { configuredEmailProvider } from "../../email/email.js";
import {
  reviewPluginSubmission,
  withListedServers,
} from "../../integrations/plugin-submissions.js";
import { routerEnv } from "../../router.js";
import type { AdminCommand, AdminContext, AdminResult } from "./admin-command.js";
import { AdminCommandError } from "./admin-command.js";

/** The admin page's review, for working through a queue from the server. */
export const pluginReviewCommand: AdminCommand = {
  path: ["plugin", "review"],
  usage: "<submissionId> approve | <submissionId> reject <reason...>",
  flags: [],
  parse: ([id, decision, ...reason]) => {
    const review = PluginSubmissionReviewSchema.safeParse(
      decision === "reject" ? { id, decision, reason: reason.join(" ") } : { id, decision },
    );
    if (!review.success || (decision === "approve" && reason.length)) return null;
    return (context) => reviewPlugin(context, review.data);
  },
};

async function reviewPlugin(
  context: AdminContext,
  input: PluginSubmissionReview,
): Promise<AdminResult> {
  try {
    const reviewed = await reviewPluginSubmission(
      {
        prisma: context.prisma,
        pluginRepoFetcher: withListedServers(context.prisma, fetchGitHubRepo),
        env: routerEnv(context.env),
        // The decision email goes out in the background; the process stays up until it is sent.
        email: configuredEmailProvider(context.env),
        onEmailError: (error) => {
          process.stderr.write(`Decision email to the submitter failed: ${String(error)}\n`);
          process.exitCode = 1;
        },
      },
      input,
      context.signal,
    );
    return {
      text: `${reviewed.id}: ${reviewed.status}`,
      json: { id: reviewed.id, status: reviewed.status },
    };
  } catch (error) {
    if (error instanceof ORPCError) throw new AdminCommandError(error.message);
    throw error;
  }
}
