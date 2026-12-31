import type { ProductAnalytics } from "@rakazo/adapter-kit";
import { createProductAnalytics } from "@rakazo/adapters";
import type { AnalyticsPersonProperties } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import type { AdminCommand, AdminResult } from "./admin-command.js";
import { AdminCommandError } from "./admin-command.js";

// Below the analytics queue's bound, so each page is delivered before the next is queued.
const PAGE_SIZE = 200;

export type AnalyticsBackfillTarget = ProductAnalytics | "dry-run" | undefined;

export function analyticsBackfillCommand(
  path: readonly string[],
  run: (prisma: PrismaClient, target: AnalyticsBackfillTarget) => Promise<AdminResult>,
): AdminCommand {
  return {
    path,
    usage: "[--dry-run]",
    flags: ["dry-run"],
    parse: (args, flags) => {
      if (args.length) return null;
      const dryRun = flags["dry-run"] === true;
      return ({ prisma }) => run(prisma, dryRun ? "dry-run" : createProductAnalytics());
    },
  };
}

/** Walks cursor-paginated rows, flushing each page of person property updates. */
export async function runAnalyticsBackfill<Row>(
  target: AnalyticsBackfillTarget,
  options: {
    readPage: (after: string | undefined, take: number) => Promise<Row[]>;
    cursorOf: (row: Row) => string;
    personProperties: (
      row: Row,
    ) =>
      | Promise<{ userId: string; properties: AnalyticsPersonProperties } | null>
      | { userId: string; properties: AnalyticsPersonProperties }
      | null;
  },
): Promise<{ dryRun: boolean; total: number; set: number }> {
  if (!target) throw new AdminCommandError("Product analytics is not configured");
  const dryRun = target === "dry-run";
  const analytics = dryRun ? undefined : target;
  let total = 0;
  let set = 0;
  let after: string | undefined;
  for (;;) {
    const page = await options.readPage(after, PAGE_SIZE);
    for (const row of page) {
      total += 1;
      const update = await options.personProperties(row);
      if (!update) continue;
      set += 1;
      analytics?.setPersonProperties(update.userId, update.properties);
    }
    await analytics?.flush();
    if (page.length < PAGE_SIZE) break;
    after = options.cursorOf(page.at(-1)!);
  }
  return { dryRun, total, set };
}
