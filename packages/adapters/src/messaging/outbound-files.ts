import type { AdapterContext, ArtifactStore } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";

export function attachmentLoader(
  deps: { prisma: PrismaClient; artifacts: Pick<ArtifactStore, "get"> },
  context: AdapterContext,
  key: string,
  onName: (name: string) => void,
) {
  // The row's file, read from the Space it must belong to: undefined for a text row, null when
  // the file is gone or not in that Space.
  return async (spaceId: string, markdown: boolean | undefined) => {
    const artifactId = fileArtifactId(key);
    if (!artifactId) return undefined;
    const artifact = await deps.prisma.artifact.findFirst({
      where: { id: artifactId, spaceId },
      select: { name: true, mimeType: true, storageKey: true, userId: true },
    });
    if (!artifact) return null;
    onName(markdown ? escapeAttachmentName(artifact.name) : artifact.name);
    const data = await deps.artifacts.get(artifact.storageKey, {
      ...context,
      spaceId,
      userId: artifact.userId,
    });
    return { name: artifact.name, mimeType: artifact.mimeType, data };
  };
}

function escapeAttachmentName(name: string): string {
  // Slack rewrites bare @mentions before rendering Markdown.
  return name
    .replace(/[\r\n]+/g, " ")
    .replace(/[\\`*_~[\]()|:!<>&]/g, "\\$&")
    .replace(/@/g, "&#64;");
}

/**
 * The artifact a reply's file row sends, from the end of its key: `msg:<message>:file:<artifact>`
 * in a 1:1 chat, `<reply key>:file:<artifact>` in a team-chat thread.
 */
export function fileArtifactId(idempotencyKey: string): string | null {
  return (
    /^(?:msg|external-message|team-chat-run):[^:]+:file:([^:]+)$/.exec(idempotencyKey)?.[1] ?? null
  );
}
