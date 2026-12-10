import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { AdminCommandError } from "./admin-command.js";
import { backfillSignupSurveyAnalytics } from "./signup-survey-analytics-backfill.js";

// One more than a page, so the run reads past the first.
const surveys = Array.from({ length: 201 }, (_, index) => ({
  userId: `user_${String(index).padStart(3, "0")}`,
  reason: index === 0 ? "   " : `Automate inbox for me@example.test #${index}`,
  source: index === 0 ? null : index === 200 ? "From friend@example.test on YouTube" : null,
}));

const prisma = {
  signupSurvey: {
    findMany: async ({ take, cursor }: { take: number; cursor?: { userId: string } }) => {
      const start = cursor ? surveys.findIndex((survey) => survey.userId === cursor.userId) + 1 : 0;
      return surveys.slice(start, start + take);
    },
  },
} as unknown as PrismaClient;

describe("signup survey analytics backfill", () => {
  it("counts without sending anything on a dry run", async () => {
    await expect(backfillSignupSurveyAnalytics(prisma, "dry-run")).resolves.toMatchObject({
      json: { dryRun: true, surveys: 201, set: 200, empty: 1 },
    });
  });

  it("redacts emails, sets person properties, and delivers every page", async () => {
    const analytics = {
      capture: vi.fn(),
      setPersonProperties: vi.fn(),
      aliasVisitor: vi.fn(),
      flush: vi.fn(),
    };
    await expect(backfillSignupSurveyAnalytics(prisma, analytics)).resolves.toMatchObject({
      json: { dryRun: false, surveys: 201, set: 200, empty: 1 },
    });
    expect(analytics.setPersonProperties).toHaveBeenCalledTimes(200);
    expect(analytics.setPersonProperties).toHaveBeenLastCalledWith("user_200", {
      signupSurveyReason: "Automate inbox for [redacted-email] #200",
      signupSurveySource: "From [redacted-email] on YouTube",
    });
    expect(analytics.flush).toHaveBeenCalledTimes(2);
    expect(analytics.capture).not.toHaveBeenCalled();
  });

  it("refuses to run when product analytics is not configured", async () => {
    await expect(backfillSignupSurveyAnalytics(prisma, undefined)).rejects.toBeInstanceOf(
      AdminCommandError,
    );
  });
});
