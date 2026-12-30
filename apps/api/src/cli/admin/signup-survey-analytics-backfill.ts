import { signupSurveyPersonProperties } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import type { AdminCommand, AdminResult } from "./admin-command.js";
import type { AnalyticsBackfillTarget } from "./analytics-backfill.js";
import { analyticsBackfillCommand, runAnalyticsBackfill } from "./analytics-backfill.js";

/**
 * Sets each signup survey's redacted free-text answers on its user's analytics person, so
 * historical answers are queryable alongside new ones. Rerunning overwrites with the same values.
 */
export const signupSurveyAnalyticsBackfillCommand: AdminCommand = analyticsBackfillCommand(
  ["signup-survey", "analytics-backfill"],
  backfillSignupSurveyAnalytics,
);

/** A dry run only counts what a run would set. */
export async function backfillSignupSurveyAnalytics(
  prisma: PrismaClient,
  target: AnalyticsBackfillTarget,
): Promise<AdminResult> {
  const {
    dryRun,
    total: surveys,
    set,
  } = await runAnalyticsBackfill(target, {
    readPage: (after, take) =>
      prisma.signupSurvey.findMany({
        where: { OR: [{ reason: { not: null } }, { source: { not: null } }] },
        select: { userId: true, reason: true, source: true },
        orderBy: { userId: "asc" },
        take,
        ...(after ? { cursor: { userId: after }, skip: 1 } : {}),
      }),
    cursorOf: (survey) => survey.userId,
    personProperties: (survey) => {
      const properties = signupSurveyPersonProperties(survey);
      return properties ? { userId: survey.userId, properties } : null;
    },
  });
  const empty = surveys - set;
  return {
    text: `${dryRun ? "Would set" : "Set"} signup survey text for ${set} of ${surveys} surveys; ${empty} were blank after trimming.`,
    json: { dryRun, surveys, set, empty },
  };
}
