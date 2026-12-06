import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { redactSecrets } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { readMessageBlocks } from "@rakazo/db";

const MAX_PRIOR_TURNS = 3;
const MAX_CANDIDATE_RUNS = 12;
const MAX_MESSAGE_CHARS = 2_000;

function boundedText(
  message: Parameters<typeof readMessageBlocks>[0],
  redactions: readonly string[],
) {
  const { blocks, intact } = readMessageBlocks(message);
  const [block] = blocks;
  if (!intact || blocks.length !== 1 || block?.kind !== "text") return;
  return redactSecrets(block.text, redactions).trim().slice(0, MAX_MESSAGE_CHARS) || undefined;
}

/** Replay canonical, completed owner mentions, not native sessions or shared group history. */
export async function primaryGroupHistory(
  prisma: Pick<PrismaClient, "run" | "message">,
  input: {
    botId: string;
    spaceId: string;
    threadId: string;
    userId: string;
    primaryRuntime: string;
    modelProvider: string;
    modelId: string;
    modelCredentialId: string;
    beforeSeq: number;
    redactions: readonly string[];
  },
): Promise<AgentRunRequest["history"]> {
  const {
    botId,
    spaceId,
    threadId,
    userId,
    primaryRuntime,
    modelProvider,
    modelId,
    modelCredentialId,
    beforeSeq,
    redactions,
  } = input;
  const priorRuns = await prisma.run.findMany({
    where: {
      botId,
      spaceId,
      threadId,
      userId,
      primaryRuntime,
      modelProvider,
      modelId,
      modelCredentialId,
      modelPinned: true,
      status: "completed",
      trigger: "user",
      routineId: null,
      sourceMessage: { threadId, role: "user", authorUserId: userId, seq: { lt: beforeSeq } },
    },
    select: {
      id: true,
      sourceMessage: { select: { id: true, threadId: true, seq: true, blocks: true } },
    },
    orderBy: [{ sourceMessage: { seq: "desc" } }, { id: "desc" }],
    // Recent completed runs can lack a replayable pair. Search a fixed window, not all history.
    take: MAX_CANDIDATE_RUNS,
  });
  const history: AgentRunRequest["history"] = [];
  const seen = new Set<string>();
  for (const { id, sourceMessage } of priorRuns) {
    if (!sourceMessage || seen.has(sourceMessage.id)) continue;
    const prompt = boundedText(sourceMessage, redactions);
    if (!prompt) continue;
    // Only the latest canonical reply counts. Multiple replies from one run must not
    // crowd out replies from other runs, and an invalid final must not revive an old reply.
    const reply = await prisma.message.findFirst({
      where: {
        threadId,
        botId,
        role: "bot",
        clientNonce: null,
        runId: id,
        seq: { gt: sourceMessage.seq, lt: beforeSeq },
      },
      select: { id: true, threadId: true, seq: true, blocks: true },
      orderBy: { seq: "desc" },
    });
    if (!reply) continue;
    const response = boundedText(reply, redactions);
    if (!response) continue;
    seen.add(sourceMessage.id);
    history.unshift(
      { id: sourceMessage.id, role: "user", content: prompt },
      { id: reply.id, role: "assistant", content: response },
    );
    if (seen.size === MAX_PRIOR_TURNS) break;
  }
  return history;
}
