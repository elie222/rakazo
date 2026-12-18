import { ATTACHMENT_MAX_COUNT } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";

export function mentionEditFileKey(message: { kind: string; engagementReason?: string | null }) {
  const reason = message.engagementReason;
  return message.kind === "mention" && reason?.startsWith("mention_edit:") ? reason : undefined;
}

/** The transcript-file nonce for one of a team-chat message's attachments. */
export function teamChatAttachmentNonce(externalMessageId: string, index: number): string {
  return `teamchat-attachment:${externalMessageId}:${index}`;
}

export async function transcriptFiles(
  prisma: PrismaClient,
  messageIds: string[],
  threadId: string,
) {
  const transcripts = await prisma.message.findMany({
    where: {
      threadId,
      externalTranscriptFor: {
        id: { in: messageIds },
      },
    },
    select: { id: true, blocks: true },
    orderBy: { seq: "asc" },
  });
  return transcripts
    .flatMap((transcript) =>
      storedMessageBlocks(transcript).filter(
        (block) => block.kind === "file" || block.kind === "image",
      ),
    )
    .slice(-ATTACHMENT_MAX_COUNT);
}
