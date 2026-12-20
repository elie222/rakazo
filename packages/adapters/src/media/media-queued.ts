import type { PrismaClient } from "@rakazo/db";
import { JsonColumnMismatchError, reportJsonColumnOnce, runAsSystem } from "@rakazo/db";
import { MEDIA_JOB_KIND, savedMediaCharge } from "./media-generation-tools.js";
import { MEDIA_POLL_DEADLINE_MS } from "./media-video-poll.js";

/** A submission still in flight holds its price this long, so a crashed turn frees it. */
const SUBMISSION_HOLD_MS = 10 * 60_000;

/** A submission counts its own hold and earlier ones so the first requests that fit go ahead. */
export type HeldMedia = { id: string; createdAt: Date };

/**
 * What the organization's generations still in flight will charge once they complete, so they
 * hold their price from submission and concurrent submissions cannot overspend the balance. One
 * already charged counts only as its charge. Past the poll deadline a video holds nothing, so one
 * left waiting (its hosted model since turned off) never keeps the balance; if it does finish,
 * its charge still counts.
 */
export async function queuedMediaHolds(
  prisma: Pick<PrismaClient, "externalEffect" | "mediaCharge">,
  organizationId: string,
  heldBy?: HeldMedia,
) {
  const jobs = await prisma.externalEffect.findMany({
    where: {
      kind: MEDIA_JOB_KIND,
      space: { organizationId },
      OR: [
        {
          request: { path: ["tool"], equals: "generate_video" },
          status: { in: ["media_pending", "media_polling"] },
          createdAt: { gte: new Date(Date.now() - MEDIA_POLL_DEADLINE_MS) },
        },
        {
          status: "media_submitting",
          AND: [
            { createdAt: { gte: new Date(Date.now() - SUBMISSION_HOLD_MS) } },
            heldBy
              ? {
                  OR: [
                    { createdAt: { lt: heldBy.createdAt } },
                    { createdAt: heldBy.createdAt, id: { lte: heldBy.id } },
                  ],
                }
              : {},
          ],
        },
      ],
    },
    select: { id: true, request: true },
  });
  const sources: string[] = [];
  if (!jobs.length) return { micros: 0, sources };
  const charged = await runAsSystem("charges of an organization's queued media", () =>
    prisma.mediaCharge.findMany({
      where: { source: { in: jobs.map((job) => `media:${job.id}`) } },
      select: { source: true },
    }),
  );
  const done = new Set(charged.map((charge) => charge.source));
  let micros = 0;
  for (const job of jobs) {
    const source = `media:${job.id}`;
    if (done.has(source)) continue;
    try {
      const charge = savedMediaCharge(job);
      if (charge?.organizationId === organizationId) {
        micros += charge.micros;
        sources.push(source);
      }
    } catch (error) {
      if (!(error instanceof JsonColumnMismatchError)) throw error;
      reportJsonColumnOnce("Unreadable media job request", error.row);
    }
  }
  return { micros, sources };
}
