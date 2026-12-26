import { posix } from "node:path";
import type { CloudAgentFile, CloudAgentProvider, CloudAgentSnapshot } from "@rakazo/adapter-kit";
import { CloudAgentRequestRejected } from "@rakazo/adapter-kit";
import type { CloudAgentMissingFiles, MessageBlock } from "@rakazo/contracts";
import { ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";
import {
  deadlineSignal,
  inferAttachmentMimeType,
  mapConcurrent,
  ResponseTooLargeError,
  truncatePlainText,
  withAbort,
} from "@rakazo/core";
import type { CloudAgent, HeldLease } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { GENERATED_VIDEO_MAX_BYTES } from "../media/media-generation-provider.js";
import { attachWorkspaceFileToThread } from "../storage/thread-artifacts.js";
import type { CloudAgentDeps } from "./cloud-agent-service.js";

/** A demo video outlasts one status check, so copying files has its own limit. */
const FILES_MS = 2 * 60_000;
const MAX_FILES = 10;
/** One stalled file leaves room for the rest, and each file being copied is held in memory. */
const FILES_AT_ONCE = 3;
/** What a card has room to name. */
const MISSING_NAMES = 3;
const MISSING_NAME_LENGTH = 40;

type FileBlock = Extract<MessageBlock, { kind: "image" | "file" }>;
export type CopiedFiles = { files: FileBlock[]; missing?: CloudAgentMissingFiles };

/** Copy the files an ended run's report names, and say which could not be copied. */
export async function saveFiles(
  deps: CloudAgentDeps,
  agent: CloudAgent & { lease: HeldLease },
  provider: CloudAgentProvider,
  snapshot: CloudAgentSnapshot,
  card: { id: string; runId: string | null; thread: { groupId: string | null } },
): Promise<CopiedFiles | undefined> {
  const { artifacts } = deps;
  const { runId } = card;
  if (!artifacts || !runId || !provider.files || !snapshot.report) return;
  if (snapshot.status === "running" || snapshot.status === "cancelled") return;
  // A stop pressed after the run's end was recorded finds its files already shown.
  if (agent.status !== "running") return;
  const { spaceId, userId, botId } = agent;
  const owner = { operationId: agent.id, spaceId, userId, botId };
  const signal = deadlineSignal(FILES_MS, agent.lease.signal);
  const named = await provider
    .files(snapshot.id, snapshot.report, { ...owner, traceId: agent.id, signal })
    .catch((error: unknown) => {
      const rejected = error instanceof CloudAgentRequestRejected ? error.reason : undefined;
      // The agent itself was just read, so it only has no files.
      if (rejected === "not_found") return [];
      getLogger().warn("cloud agent files not listed");
      // Not the provider's own error: its wait would hold back the end of a finished run.
      if (!rejected && agent.errorCount < 3) throw new Error("Cloud agent files not listed");
      return undefined;
    });
  if (!named) return { files: [], missing: { names: [] } };
  const rank = (type: string) =>
    type.startsWith("image/") ? 0 : type.startsWith("video/") ? 1 : 2;
  const files = named
    .flatMap((file) => {
      const type = inferAttachmentMimeType(file.path);
      const maxBytes =
        type === "video/mp4"
          ? GENERATED_VIDEO_MAX_BYTES
          : (deps.maxUploadSizeBytes ?? ATTACHMENT_MAX_BYTES);
      return type && !file.ambiguous && (file.size ?? 0) <= maxBytes
        ? [{ file, type, maxBytes }]
        : [];
    })
    .sort((a, b) => rank(a.type) - rank(b.type))
    .slice(0, MAX_FILES);
  // Downloads overlap but saves take turns, so a chat cleared during one save stops the rest.
  let saving: Promise<unknown> = Promise.resolve();
  const names = distinctNames(files.map(({ file }) => file.path));
  const blocks = new Map<CloudAgentFile, FileBlock>();
  await mapConcurrent(files, FILES_AT_ONCE, async ({ file, maxBytes }) => {
    let keeping = false;
    try {
      const bytes = await file.read(maxBytes).catch((error: unknown) => {
        if (error instanceof ResponseTooLargeError) throw error;
        return file.read(maxBytes);
      });
      const attached = saving.then(() =>
        attachWorkspaceFileToThread(
          { ...deps, artifacts, maxUploadSizeBytes: maxBytes },
          {
            ...owner,
            groupId: card.thread.groupId ?? undefined,
            runId,
            filePath: file.path,
            name: names.get(file.path),
            bytes,
            onAttached: async (tx) => {
              // A save that outlasts the limit is not shown, so it must not be kept either.
              signal.throwIfAborted();
              keeping = true;
              // Clearing a private chat deletes the run that marks its files private.
              await tx.message.findUniqueOrThrow({ where: { id: card.id }, select: { id: true } });
            },
          },
        ),
      );
      saving = Promise.allSettled([attached]);
      const { block } = await withAbort(attached, signal).catch((error: unknown) => {
        if (keeping) return attached;
        throw error;
      });
      blocks.set(file, block);
    } catch {
      // The error can hold a signed link, so only the failure is logged.
      getLogger().warn("cloud agent file not copied");
    }
  });
  const missing = named.filter((file) => !blocks.has(file));
  return {
    files: files.flatMap(({ file }) => blocks.get(file) ?? []),
    ...(missing.length ? { missing: missingFiles(missing) } : {}),
  };
}

function missingFiles(files: CloudAgentFile[]): CloudAgentMissingFiles {
  const names = files.slice(0, MISSING_NAMES).map(({ path }) => {
    const name = posix.basename(path);
    const cut = truncatePlainText(name, MISSING_NAME_LENGTH);
    return cut === name ? name : `${cut}…`;
  });
  return { count: files.length, names };
}

/** Files of one name from different folders are told apart by those folders, not kept as versions. */
function distinctNames(paths: string[]) {
  const names = new Map<string, string>();
  const nameOf = (path: string) => posix.basename(path).toLowerCase();
  for (const path of paths) {
    const same = paths.filter((other) => nameOf(other) === nameOf(path)).map((p) => p.split("/"));
    if (same.length < 2) continue;
    let shared = 0;
    while (same.every((parts) => parts[shared] === same[0]![shared])) shared += 1;
    names.set(path, path.split("/").slice(shared).join(" "));
  }
  return names;
}
