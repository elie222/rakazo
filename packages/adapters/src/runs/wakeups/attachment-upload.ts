import { randomUUID } from "node:crypto";
import type { BackgroundJobPayloads } from "@rakazo/adapter-kit";
import {
  attachmentUploadJob,
  attachmentUploadJobKey,
  messagingReplyJob,
} from "@rakazo/adapter-kit";
import { ARTIFACT_DESCRIPTION_MAX_LENGTH } from "@rakazo/contracts";
import {
  deadlineSignal,
  isBackgroundRunTrigger,
  isTerminal,
  messageBlockForArtifact,
  withAbort,
} from "@rakazo/core";
import type { Artifact, AttachmentUpload, Prisma, Run } from "@rakazo/db";
import {
  assertRunCanWriteHistory,
  contentEncryptionOf,
  openArtifact,
  sealArtifact,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  withResolvedArtifactVersion,
  withTransactionRetry,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import {
  runPrivateMember,
  storeWorkspaceAttachment,
  workspaceAttachment,
} from "../../storage/thread-artifacts.js";
import { persistMessageInTransaction, runLeaseFor } from "../assembly/run-messages.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import type { ToolCall } from "../tools/run-tool-gate.js";

type UploadDeps = Pick<
  ExecutorDeps,
  | "prisma"
  | "events"
  | "artifacts"
  | "jobs"
  | "messagingDelivery"
  | "maxUploadSizeBytes"
  | "runLease"
>;
type UploadRun = Pick<Run, "id" | "botId" | "userId" | "spaceId" | "threadId" | "trigger">;
type Payload = BackgroundJobPayloads["attachment.upload"];
const UPLOAD_TIMEOUT_MS = 120_000;
const BACKUP_DELAY_MS = UPLOAD_TIMEOUT_MS + 30_000;

export class AttachmentEffectChangedError extends Error {}
class AlreadySettled extends Error {}
class CancelledUpload extends Error {}

async function* source(bytes: Uint8Array) {
  yield bytes;
}

async function collect(chunks: AsyncIterable<Buffer>) {
  const parts: Buffer[] = [];
  for await (const part of chunks) parts.push(part);
  return Buffer.concat(parts);
}

/** Only acceptance needs the run lease. The immutable snapshot outlives that attempt. */
export async function startAttachmentUpload(
  deps: UploadDeps,
  run: UploadRun,
  call: ToolCall,
  file: { filePath: string; groupId?: string; bytes: Uint8Array },
  result: object,
) {
  if (!deps.artifacts) throw new Error("artifact storage unavailable");
  const { name, mimeType } = workspaceAttachment(
    {
      ...file,
      name: typeof call.args.name === "string" ? call.args.name : undefined,
    },
    deps.maxUploadSizeBytes,
  );
  const id = call.applied?.effect.id ?? randomUUID();
  const payload = { runId: run.id, uploadId: id };
  const ring = contentEncryptionOf(deps.prisma)?.ring;
  const snapshot = Buffer.from(file.bytes);
  const bytes = ring?.encryptWrites
    ? await collect(
        sealArtifact(await ring.current(run.spaceId), `${run.id}:${id}`, source(snapshot)),
      )
    : snapshot;
  const memberUserId = await runPrivateMember(deps.prisma, run.id);
  const data = {
    id,
    runId: run.id,
    groupId: file.groupId ?? null,
    memberUserId,
    name,
    mimeType,
    description:
      typeof call.args.description === "string"
        ? call.args.description.trim().slice(0, ARTIFACT_DESCRIPTION_MAX_LENGTH)
        : null,
    bytes,
    sealed: Boolean(ring?.encryptWrites),
  };
  // Reserve under the same short lock as direct uploads. Storage can finish in any order.
  const upload = await withTransactionRetry(() =>
    withResolvedArtifactVersion(
      deps.prisma,
      {
        spaceId: run.spaceId,
        botId: run.botId,
        groupId: file.groupId,
        memberUserId,
        name,
      },
      async (tx, { version }) => {
        await assertRunCanWriteHistory(tx, run.id, { lease: runLeaseFor(deps, run.id) });
        if (!(await call.persistEffectResult(result, tx))) throw new AttachmentEffectChangedError();
        const upload = { ...data, version };
        await tx.attachmentUpload.create({ data: upload, select: { id: true } });
        await deps.jobs.enqueueIn(
          tx,
          attachmentUploadJob(payload, new Date(Date.now() + BACKUP_DELAY_MS)),
        );
        return upload;
      },
      THREAD_LOCK_TRANSACTION_OPTIONS,
    ),
  );
  // The normal path uses the captured bytes directly. Only recovery reads the snapshot back.
  void bestEffort(
    "start attachment upload",
    settle(deps, run, upload, snapshot).catch(async (error) => {
      getLogger().warn("attachment upload deferred", { error, "run.id": run.id });
      await deps.jobs.enqueue(attachmentUploadJob(payload));
    }),
  );
}

export async function recoverAttachmentUpload(
  deps: UploadDeps,
  payload: Payload,
  lastAttempt: boolean,
) {
  const upload = await deps.prisma.attachmentUpload.findUnique({
    where: { id: payload.uploadId, runId: payload.runId },
    include: {
      run: {
        select: {
          id: true,
          spaceId: true,
          userId: true,
          threadId: true,
          botId: true,
          trigger: true,
        },
      },
    },
  });
  if (!upload) return;
  const { run } = upload;
  try {
    const bytes = upload.sealed
      ? await collect(
          openArtifact(
            async (keyId) => {
              const key = await contentEncryptionOf(deps.prisma)?.ring.byId(keyId);
              if (key?.spaceId !== run.spaceId) throw new Error("Attachment key unavailable");
              return key;
            },
            `${run.id}:${upload.id}`,
            source(upload.bytes),
          ),
        )
      : upload.bytes;
    await settle(deps, run, upload, bytes);
  } catch (error) {
    if (!lastAttempt) throw error;
    getLogger().error("attachment upload failed", error, { "run.id": run.id });
    await settle(deps, run, upload);
  }
}

/** Consuming the snapshot and posting its outcome commit together, even on the final failure. */
async function settle(
  deps: UploadDeps,
  run: UploadRun,
  upload: AttachmentUpload,
  bytes?: Uint8Array,
): Promise<void> {
  let committed: Awaited<ReturnType<typeof persistMessageInTransaction>> | undefined;
  let mirror = false;
  const claim = async (tx: Prisma.TransactionClient) => {
    // Take the thread lock before consuming the snapshot, in the same order as clearThread.
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${run.threadId} FOR UPDATE`;
    const claimed = await tx.attachmentUpload.deleteMany({ where: { id: upload.id } });
    if (!claimed.count) throw new AlreadySettled();
    await deps.jobs.cancelIn(tx, attachmentUploadJobKey(upload.id));
    return upload.version;
  };
  const commit = async (tx: Prisma.TransactionClient, artifact?: Artifact) => {
    const current = await tx.run.findUniqueOrThrow({
      where: { id: run.id },
      select: { status: true },
    });
    if (current.status === "cancelled") {
      if (artifact) throw new CancelledUpload();
      return;
    }
    if (isBackgroundRunTrigger(run.trigger)) return;
    committed = await persistMessageInTransaction(
      tx,
      run,
      "bot",
      [
        artifact
          ? messageBlockForArtifact(artifact)
          : {
              kind: "text",
              text: "I couldn't upload the attachment. Please ask me to send it again.",
            },
      ],
      run.trigger === "bot_message" ? false : undefined,
      attachmentUploadJobKey(upload.id),
    );
    mirror =
      isTerminal(current.status) &&
      ["messaging", "bot_message", "helper_result"].includes(run.trigger);
    if (mirror)
      await deps.jobs.enqueueIn(
        tx,
        messagingReplyJob(run.id, new Date(Date.now() + BACKUP_DELAY_MS)),
      );
  };
  try {
    if (bytes) {
      const { prisma, events, artifacts } = deps;
      if (!artifacts) throw new Error("artifact storage unavailable");
      const signal = deadlineSignal(UPLOAD_TIMEOUT_MS);
      await withAbort(
        storeWorkspaceAttachment(
          { prisma, events, artifacts },
          {
            spaceId: run.spaceId,
            userId: run.userId,
            botId: run.botId,
            runId: run.id,
            groupId: upload.groupId ?? undefined,
            memberUserId: upload.memberUserId,
            claimReservedVersion: claim,
            name: upload.name,
            mimeType: upload.mimeType,
            description: upload.description ?? undefined,
            bytes,
            operationId: upload.id,
            signal,
            onAttached: async (tx, artifact) => {
              signal.throwIfAborted();
              await commit(tx, artifact);
            },
          },
        ),
        signal,
      );
    } else
      await withTransactionRetry(() =>
        deps.prisma.$transaction(async (tx) => {
          await claim(tx);
          await commit(tx);
        }, THREAD_LOCK_TRANSACTION_OPTIONS),
      );
  } catch (error) {
    if (error instanceof AlreadySettled) return;
    // Roll back artifact creation on cancellation, then discard the pending snapshot.
    if (error instanceof CancelledUpload) return settle(deps, run, upload);
    throw error;
  }
  if (committed)
    await bestEffort(
      "attachment notification",
      deps.events.notify(run.threadId, committed.eventSeq, committed.firstResponseRunId),
    );
  if (mirror) await bestEffort("attachment delivery", deps.messagingDelivery?.deliverRun(run.id));
}
