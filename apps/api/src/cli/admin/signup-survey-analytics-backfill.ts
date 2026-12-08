import type { ProductAnalytics } from "@rakazo/adapter-kit";
import { createProductAnalytics } from "@rakazo/adapters";
import { signupSurveyAnalyticsText } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import type { AdminCommand, AdminResult } from "./admin-command.js";
import { AdminCommandError } from "./admin-command.js";

// Below the analytics queue's bound, so each page is delivered before the next is queued.
const PAGE_SIZE = 200;

/**
 * Sets each signup survey's redacted free-text answers on its user's analytics person, so
 * historical answers are queryable alongside new ones. Rerunning overwrites with the same values.
 */
export const signupSurveyAnalyticsBackfillCommand: AdminCommand = {
  path: ["signup-survey", "analytics-backfill"],
  usage: "[--dry-run]",
  flags: ["dry-run"],
  parse: (args, flags) => {
    if (args.length) return null;
    const dryRun = flags["dry-run"] === true;
    return ({ prisma }) =>
      backfillSignupSurveyAnalytics(prisma, dryRun ? "dry-run" : createProductAnalytics());
  },
};

/** A dry run only counts what a run would set. */
export async function backfillSignupSurveyAnalytics(
  prisma: PrismaClient,
  target: ProductAnalytics | "dry-run" | undefined,
): Promise<AdminResult> {
  if (!target) throw new AdminCommandError("Product analytics is not configured");
  const dryRun = target === "dry-run";
  const analytics = dryRun ? undefined : target;
  let surveys = 0;
  let set = 0;
  let after: string | undefined;
  for (;;) {
    const page = await prisma.signupSurvey.findMany({
      where: { OR: [{ reason: { not: null } }, { source: { not: null } }] },
      select: { userId: true, reason: true, source: true },
      orderBy: { userId: "asc" },
      take: PAGE_SIZE,
      ...(after ? { cursor: { userId: after }, skip: 1 } : {}),
    });
    for (const survey of page) {
      surveys += 1;
      const text = signupSurveyAnalyticsText(survey);
      if (!text.reason && !text.surveySource) continue;
      set += 1;
      analytics?.setPersonProperties(survey.userId, {
        ...(text.reason ? { signupSurveyReason: text.reason } : {}),
        ...(text.surveySource ? { signupSurveySource: text.surveySource } : {}),
      });
    }
    await analytics?.flush();
    if (page.length < PAGE_SIZE) break;
    after = page.at(-1)!.userId;
  }
  const empty = surveys - set;
  return {
    text: `${dryRun ? "Would set" : "Set"} signup survey text for ${set} of ${surveys} surveys; ${empty} were blank after trimming.`,
    json: { dryRun, surveys, set, empty },
  };
}
