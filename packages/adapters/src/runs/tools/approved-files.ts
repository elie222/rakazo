import { createHash } from "node:crypto";
import type { ComputerFile, ComputerFiles } from "@rakazo/adapter-kit";
import type { Prisma } from "@rakazo/db";
import {
  appendEventInTransaction,
  changeMessageBlocks,
  loadShownFiles,
  saveShownFiles,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { readComputerFiles } from "../../computers/read-computer-files.js";
import { withAllowedConnections } from "../../integrations/connection-context.js";
import { sanitizeConnectorError } from "../../integrations/connector-safety.js";
import type { RunContext } from "../assembly/run-context.js";
import { renewRunLease } from "../lifecycle/run-lifecycle.js";
import {
  FILE_CHANGED_ON_CARD,
  FILE_CHANGED_RESULT,
  FILE_NOT_COMPARED_ON_CARD,
} from "./approved-files.prompt.js";
import type { ToolCall } from "./run-tool-gate.js";
import { connectorFileReader } from "./run-tools-files.js";

/** A file from the bot's computer that a call sends, as its approval card shows it. */
export interface CallFile {
  path: string;
  name: string;
  size: number;
  /** SHA-256 of the contents; empty when the file could not be read. */
  hash: string;
  error?: string;
  /** Not the file the last card showed. */
  changed?: true;
}

const hashOf = ({ content }: ComputerFile) => createHash("sha256").update(content).digest("hex");

/**
 * Reads every file a connector call would send. `error` is the first reason the call cannot send
 * them. A computer that fails to start throws, so the run retries with its approval intact.
 */
export async function readCallFiles(
  ctx: RunContext,
  call: ToolCall,
): Promise<{ files: CallFile[]; error?: string }> {
  const { connector, prisma } = ctx.deps;
  if (!call.connectorCall.route || !connector?.computerFiles) return { files: [] };
  let wanted: ComputerFiles | undefined;
  try {
    wanted = await connector.computerFiles(
      { ...call.connectorCall, args: call.args },
      await withAllowedConnections(prisma, ctx.context),
    );
  } catch (error) {
    ctx.context.signal.throwIfAborted();
    return { files: [], error: sanitizeConnectorError(error) };
  }
  if (!wanted?.paths.length) return { files: [] };
  if (ctx.computer.available !== false) await ctx.computer.get("tool", call.name);
  const files: CallFile[] = [];
  for await (const read of readComputerFiles(wanted, connectorFileReader(ctx, call))) {
    ctx.context.signal.throwIfAborted();
    const { path } = read;
    files.push(
      "file" in read
        ? {
            path,
            name: read.file.name,
            size: read.file.content.byteLength,
            hash: hashOf(read.file),
          }
        : { path, name: path, size: 0, hash: "", error: read.error },
    );
  }
  return { files, error: files.find((file) => file.error)?.error };
}

/**
 * Compares an approved call's files with the ones its card showed. `approved` holds their hashes by
 * path when they are the same; `askAgain` is the reason a new card gives; `error` when a file can no
 * longer be read. Undefined when the connector names no files.
 */
export async function checkApprovedFiles(
  ctx: RunContext,
  call: ToolCall,
): Promise<
  | { approved: Record<string, string> }
  | { askAgain: string; files: CallFile[] }
  | { error: string }
  | undefined
> {
  const { files, error } = await readCallFiles(ctx, call);
  if (error) return { error };
  if (!files.length) return undefined;
  const shown = await loadShownFiles(ctx.deps.prisma, ctx.run, call.applied!.effect.id);
  if (!shown) return { askAgain: FILE_NOT_COMPARED_ON_CARD, files };
  const compared = files.map((file) =>
    shown[file.path] === file.hash ? file : { ...file, changed: true as const },
  );
  const paths = new Set(files.map(({ path }) => path));
  return compared.some((file) => file.changed) || paths.size !== Object.keys(shown).length
    ? { askAgain: FILE_CHANGED_ON_CARD, files: compared }
    : { approved: shown };
}

/**
 * Runs in the transaction that posts a card. Keeps the files it shows. When an approved call asks
 * again, it also takes the approval back and closes the old card, so a crash leaves either the
 * approved call or the new card.
 */
export async function recordShownFiles(
  tx: Prisma.TransactionClient,
  ctx: RunContext,
  { id, status }: { id: string; status: string },
  files: CallFile[] | undefined,
): Promise<void> {
  if (!files?.length) return;
  await saveShownFiles(
    tx,
    ctx.run,
    id,
    Object.fromEntries(files.map(({ path, hash }) => [path, hash])),
  );
  if (status !== "approved") return;
  await tx.externalEffect.update({ where: { id, status }, data: { status: "intended" } });
  await expireCardIn(tx, ctx, id);
}

/**
 * Reads the files a connector sends. When the gate compared them with an approved card, each still
 * has to be that file; any other stops the call before it sends, and `refused` says so.
 */
export function approvedFileReader(ctx: RunContext, call: ToolCall) {
  const read = connectorFileReader(ctx, call);
  const { approvedFiles } = call;
  if (!approvedFiles) return { read, refused: () => false };
  let refused = false;
  return {
    refused: () => refused,
    read: async (path: string): Promise<ComputerFile> => {
      try {
        const file = await read(path);
        if (approvedFiles[path] !== hashOf(file)) throw new Error(FILE_CHANGED_RESULT);
        return file;
      } catch (error) {
        refused = true;
        throw error;
      }
    },
  };
}

/**
 * Ends an approved call that will not be sent, so nothing later goes out on its approval. An
 * interrupted run, or one another worker took over, keeps it for the next attempt.
 */
export async function closeUnsent(
  ctx: RunContext,
  call: ToolCall,
  message: string,
  cause?: unknown,
): Promise<unknown> {
  if (
    cause !== undefined &&
    (ctx.context.signal.aborted ||
      !(await renewRunLease(ctx.deps, ctx.runId, ctx.workerId, ctx.fence)))
  )
    throw cause;
  let settled: unknown;
  try {
    settled = await call.claimOrReturn("approved");
  } catch (error) {
    throw cause ?? error;
  }
  if (settled !== undefined) return settled;
  const result = await call.finish({ error: message });
  await expireCard(ctx, call.applied!.effect.id);
  return result;
}

/** Shows an answered card as expired: what it approved was not done. */
export async function expireCard(ctx: RunContext, effectId: string): Promise<void> {
  await bestEffort(
    "expire an approval card",
    (async () => {
      const event = await ctx.deps.prisma.$transaction(
        (tx) => expireCardIn(tx, ctx, effectId),
        THREAD_LOCK_TRANSACTION_OPTIONS,
      );
      if (event) await ctx.deps.events.notify(event.threadId, event.seq);
    })(),
  );
}

async function expireCardIn(tx: Prisma.TransactionClient, ctx: RunContext, effectId: string) {
  const { run, runId } = ctx;
  // Newest first: a call that asked again has an older card too. A helper's card is in the main
  // chat, so it is found by run.
  const messages = await tx.message.findMany({
    where: { runId, role: "bot", blocks: { array_contains: [{ kind: "ask" }] } },
    orderBy: { seq: "desc" },
  });
  for (const message of messages) {
    const changed = changeMessageBlocks(message, (block) =>
      block.kind === "ask" && block.approvalEffectId === effectId
        ? { ...block, expired: true as const }
        : block,
    );
    if (!changed) continue;
    const { id: messageId, threadId } = message;
    await tx.message.update({ where: { id: messageId }, data: { blocks: changed.stored } });
    const { seq } = await appendEventInTransaction(tx, {
      spaceId: run.spaceId,
      threadId,
      botId: run.botId,
      type: "thread.message.updated",
      runId,
      payload: { messageId, role: "bot", blocks: changed.blocks },
    });
    return { threadId, seq };
  }
  return undefined;
}
