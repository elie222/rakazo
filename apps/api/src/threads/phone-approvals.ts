import type { MessageBlock } from "@rakazo/contracts";
import { PHONE_APP_USAGE_TOOL } from "@rakazo/contracts";
import type { Prisma } from "@rakazo/db";
import { phoneApprovalDetail, phoneApprovalTarget } from "@rakazo/db";

type Message = { threadId: string; runId?: string | null; blocks: MessageBlock[] };
type Viewer = { spaceId: string; userId: string };

// Work on the response's own block arrays. Never cache the owner's label in a shared event.
export async function showPhoneApprovals(
  prisma: Pick<Prisma.TransactionClient, "externalEffect" | "$queryRaw">,
  messages: Message[],
  viewer: Viewer | undefined,
) {
  const cards = messages.flatMap(({ blocks, threadId, runId }) =>
    blocks.flatMap((ask, index) =>
      ask?.kind === "ask" && ask.approvalEffectId
        ? [{ ask, index, blocks, threadId, runId, id: ask.approvalEffectId }]
        : [],
    ),
  );
  if (!cards.length) return;
  // Old cards have no revision. Identify them by the original tool, never by the card text.
  const effects = await prisma.externalEffect.findMany({
    where: {
      id: { in: cards.map((c) => c.id) },
      kind: PHONE_APP_USAGE_TOOL,
    },
    select: { id: true, runId: true, spaceId: true, kind: true, request: true, status: true },
  });
  const byId = new Map(effects.map((effect) => [effect.id, effect]));
  for (const { ask, index, blocks, threadId, runId, id } of cards) {
    const effect = byId.get(id);
    if (!effect && !ask.phoneReview) continue;
    const detail = effect ? phoneApprovalDetail(ask, effect) : undefined;
    const safe = { ...ask, phoneReview: undefined, detail, detailFormat: "text" as const };
    if (ask.status === "answered") {
      blocks[index] = safe;
      continue;
    }
    const target =
      viewer &&
      effect?.status === "intended" &&
      effect.spaceId === viewer.spaceId &&
      effect.runId === runId &&
      ask.phoneReview?.length === 64
        ? await phoneApprovalTarget(prisma, { ...viewer, runId, threadId }, effect, "display")
        : undefined;
    if (target && target.revision === ask.phoneReview) {
      blocks[index] = {
        ...safe,
        phoneReview: target.revision,
        detail: [target.label, detail].filter(Boolean).join("\n"),
      };
    } else {
      blocks[index] = {
        ...safe,
        phoneReview: "unavailable",
        detail: ["Cannot verify this phone. Check your devices and ask again.", detail]
          .filter(Boolean)
          .join("\n"),
        actions: ask.actions?.filter((action) => action.id === "deny"),
      };
    }
  }
}
