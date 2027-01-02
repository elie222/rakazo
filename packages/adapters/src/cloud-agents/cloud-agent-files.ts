import { posix } from "node:path";
import type { CloudAgentFile, CloudAgentProvider, CloudAgentSnapshot } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { ATTACHMENT_SINGLE_UPLOAD_MAX_BYTES } from "@rakazo/contracts";
import { deadlineSignal, inferAttachmentMimeType } from "@rakazo/core";
import type { CloudAgent, HeldLease, PrismaClient } from "@rakazo/db";
import { messageAttachments } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { attachWorkspaceFileToThread } from "../storage/thread-artifacts.js";
import type { CloudAgentDeps } from "./cloud-agent-service.js";

const FILES_MS = 2 * 60_000;
const MAX_FILES = 10;
/** As many files as Cursor lists. */
const MAX_MISSING = 100;

/** `missing` names the files that could not be copied, and is empty when they could not be listed. */
export type CopiedFiles = { files: MessageBlock[]; missing?: string[] };

/** Copies the files an ended run made, pictures first, then videos. */
export async function copyCloudAgentFiles(
  deps: CloudAgentDeps,
  agent: CloudAgent & { lease: HeldLease },
  provider: CloudAgentProvider,
  snapshot: CloudAgentSnapshot,
): Promise<CopiedFiles> {
  const { artifacts, prisma } = deps;
  const copied: CopiedFiles = { files: [] };
  if (!artifacts || !provider.files || !snapshot.latestRunId) return copied;
  const card = await prisma.message.findUnique({
    where: { id: agent.messageId ?? "" },
    select: { id: true, runId: true, thread: { select: { groupId: true } } },
  });
  if (!card?.runId) return copied;
  const { spaceId, userId, botId } = agent;
  const owner = { operationId: agent.id, spaceId, userId, botId };
  const signal = deadlineSignal(FILES_MS, agent.lease.signal);
  // Each file is held in memory while it is copied.
  const maxBytes = Math.min(
    deps.maxUploadSizeBytes ?? ATTACHMENT_SINGLE_UPLOAD_MAX_BYTES,
    ATTACHMENT_SINGLE_UPLOAD_MAX_BYTES,
  );
  const listed = await provider
    .files(snapshot.id, snapshot.latestRunId, { ...owner, traceId: agent.id, signal })
    .catch(() => {
      getLogger().warn("cloud agent files not listed");
      return undefined;
    });
  if (!listed) return { files: [], missing: [] };
  const supported = listed
    .filter((file) => inferAttachmentMimeType(file.path))
    .sort((a, b) => fileRank(a.path) - fileRank(b.path));
  const missing = new Set<CloudAgentFile>(listed);
  for (const file of supported.slice(0, MAX_FILES)) {
    try {
      const { block } = await attachWorkspaceFileToThread(
        { prisma, artifacts, maxUploadSizeBytes: maxBytes, events: deps.events },
        {
          ...owner,
          groupId: card.thread.groupId ?? undefined,
          runId: card.runId,
          filePath: file.path,
          bytes: await file.read(maxBytes),
          // Clearing a private chat deletes the run that marks its files private.
          onAttached: async (tx) => {
            await tx.message.findUniqueOrThrow({ where: { id: card.id }, select: { id: true } });
          },
        },
      );
      copied.files.push(block);
      missing.delete(file);
    } catch {
      // The error can hold a signed link.
      getLogger().warn("cloud agent file not copied");
    }
  }
  if (missing.size)
    copied.missing = [...missing].slice(0, MAX_MISSING).map((file) => posix.basename(file.path));
  return copied;
}

const FILES_NONCE = "cloud-agent-files:";

export function cloudAgentFilesNonce(agentId: string, generation: number | "") {
  return `${FILES_NONCE}${agentId}:${generation}`;
}

/** The files coding agents put in these messages, which are newest first. */
export function cloudAgentFileBlocks(
  messages: ReadonlyArray<{ clientNonce: string | null; blocks: MessageBlock[] }>,
) {
  return messages
    .filter(({ clientNonce }) => clientNonce?.startsWith(FILES_NONCE))
    .toReversed()
    .flatMap(({ blocks }) =>
      blocks.filter((block) => block.kind === "image" || block.kind === "file"),
    );
}

/** The files an agent's runs put in this chat, oldest first. */
export async function postedCloudAgentFiles(
  prisma: PrismaClient,
  chat: { spaceId: string; threadId: string },
  agentId: string,
) {
  const messages = await prisma.message.findMany({
    where: {
      threadId: chat.threadId,
      clientNonce: { startsWith: cloudAgentFilesNonce(agentId, "") },
    },
    orderBy: { seq: "asc" },
    select: { id: true, blocks: true },
  });
  return [...(await messageAttachments(prisma, chat, messages)).values()].flat();
}

function fileRank(path: string) {
  const type = inferAttachmentMimeType(path);
  return type?.startsWith("image/") ? 0 : type?.startsWith("video/") ? 1 : 2;
}
