import type { SnapshotTreeEntry } from "@boatdev/sdk";
import type { ComputerFileEntry } from "@rakazo/adapter-kit";
import { SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import {
  anySignal,
  cancelResponseBody,
  deadlineSignal,
  ResponseTooLargeError,
  readResponseWithin,
} from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { normalizeWorkspacePath } from "../../../computers/screens/computer-support.js";
import type { BoatSandboxSdk } from "./boat-client.js";
import { BoatApiError } from "./boat-errors.js";

type SnapshotClient = Pick<
  BoatSandboxSdk,
  "get" | "getStop" | "getLatestSandboxSnapshot" | "getSnapshotFileRaw" | "getSnapshotTree"
>;

/** A slow snapshot lookup should give way to the normal live read. */
const STOPPED_READ_TIMEOUT_MS = 30_000;
const WORKSPACE_TREE_ROOTS = [
  "home/user/rakazo-home",
  "home_user/rakazo-home",
  "rakazo-home",
] as const;

type Step = "get" | "latest" | "stop" | "file" | "read" | "tree";

function fallBackToLiveRead(
  report: { reason?: string; status?: number },
  reason: string,
  status?: number,
) {
  report.reason = reason;
  report.status = status;
  getLogger().info("computer.stopped_file_fallback", { provider: "boat", reason, status });
  return undefined;
}

export async function readBoatStoppedFile(
  client: SnapshotClient,
  sandboxId: string,
  path: string,
  callerSignal: AbortSignal,
  { maxBytes, savedAt }: { maxBytes: number; savedAt?: Date },
): Promise<Uint8Array | undefined> {
  const signal = deadlineSignal(STOPPED_READ_TIMEOUT_MS, callerSignal);
  const startedAt = Date.now();
  const stepMs: Partial<Record<Step, number>> = {};
  const unfinished = new Map<Step, number>();
  const cutOff = new Set<Step>();
  const report: { reason?: string; status?: number; bytes?: number } = {};

  const timed = <T>(step: Step, call: Promise<T>): Promise<T> => {
    unfinished.set(step, Date.now());
    const finish = () => {
      stepMs[step] = Date.now() - (unfinished.get(step) ?? startedAt);
      unfinished.delete(step);
    };
    return call.then(
      (value) => {
        finish();
        return value;
      },
      (error: unknown) => {
        finish();
        if (signal.aborted && !callerSignal.aborted) cutOff.add(step);
        throw error;
      },
    );
  };

  /**
   * A request started before the check that decides whether it is needed. Its failure surfaces
   * only where `result` is awaited, and `drop` cancels it without delaying the fallback.
   */
  const startAside = <T>(step: Step, call: (signal: AbortSignal) => Promise<T>) => {
    const controller = new AbortController();
    const settled = timed(step, call(anySignal([signal, controller.signal]))).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    return {
      result: async (): Promise<T> => {
        const outcome = await settled;
        if ("error" in outcome) throw outcome.error;
        return outcome.value;
      },
      drop: (release?: (value: T) => void) => {
        controller.abort();
        void settled.then((outcome) => {
          if ("value" in outcome) release?.(outcome.value);
        });
      },
    };
  };

  let outcome: "read" | "fallback" | "too_large" | "aborted" | "error" = "error";
  try {
    // Boat serves the latest snapshot by sandbox id, so it is asked for alongside the sandbox.
    const latest = startAside("latest", (aside) =>
      client.getLatestSandboxSnapshot({ sandboxId }, { signal: aside }),
    );
    let sandbox: Awaited<ReturnType<SnapshotClient["get"]>>["sandbox"];
    try {
      ({ sandbox } = await timed("get", client.get({ sandboxId }, { signal })));
    } catch (error) {
      latest.drop();
      throw error;
    }
    const { stoppedAt, snapshotCompletedAt, snapshotVerifiedAt, stop } = sandbox;
    if (
      sandbox.state !== "archived" ||
      sandbox.dataExpiredAt ||
      sandbox.wipePendingUntilRestart ||
      !sandbox.snapshotAvailable ||
      !stoppedAt ||
      !snapshotCompletedAt ||
      stop?.status !== "completed" ||
      !stop.endedAt ||
      stop.endedAt < stoppedAt ||
      (savedAt && savedAt > snapshotCompletedAt)
    ) {
      latest.drop();
      outcome = "fallback";
      return fallBackToLiveRead(report, "unverified_stop");
    }
    const snapshot = (await latest.result()).snapshot;
    if (
      snapshot?.sandboxId !== sandboxId ||
      snapshot.status !== "completed" ||
      snapshot.origin !== "captured" ||
      snapshot.completedAt?.getTime() !== snapshotCompletedAt.getTime()
    ) {
      outcome = "fallback";
      return fallBackToLiveRead(report, "unverified_snapshot");
    }

    // A forced stop can retain an older snapshot. Verify the save was checked during this
    // stop, allowing Boat to reuse an unchanged snapshot when its disk check found no writes.
    // The file is requested alongside that check but only returned once the check passes.
    const file = startAside("file", (aside) =>
      client.getSnapshotFileRaw({ snapshotId: snapshot.id, path }, { signal: aside }),
    );
    let operation: Awaited<ReturnType<SnapshotClient["getStop"]>>["stop"];
    try {
      ({ stop: operation } = await timed(
        "stop",
        client.getStop({ sandboxId, stopId: stop.id }, { signal }),
      ));
    } catch (error) {
      file.drop(({ raw }) => cancelResponseBody(raw));
      throw error;
    }
    const verifiedAt = snapshotVerifiedAt ?? snapshotCompletedAt;
    if (
      operation.status !== "completed" ||
      operation.id !== stop.id ||
      !operation.requestedAt ||
      verifiedAt < operation.requestedAt
    ) {
      file.drop(({ raw }) => cancelResponseBody(raw));
      outcome = "fallback";
      return fallBackToLiveRead(report, "unverified_snapshot");
    }

    const { raw } = await file.result();
    if (raw.headers.get("x-snapshot-entry-kind") !== "file") {
      cancelResponseBody(raw);
      outcome = "fallback";
      return fallBackToLiveRead(report, "not_a_file");
    }
    const bytes = await timed(
      "read",
      readResponseWithin(raw, {
        maxBytes,
        signal,
        tooLargeMessage: "Saved file is too large",
      }),
    );
    outcome = "read";
    report.bytes = bytes.byteLength;
    return bytes;
  } catch (error) {
    if (callerSignal.aborted) outcome = "aborted";
    callerSignal.throwIfAborted();
    // The live path handles API refusals, including files or snapshots the index cannot serve.
    outcome = "fallback";
    if (signal.aborted) return fallBackToLiveRead(report, "deadline");
    if (error instanceof ResponseTooLargeError) {
      outcome = "too_large";
      throw new SandboxFileTooLargeError(maxBytes, { cause: error });
    }
    if (error instanceof BoatApiError)
      return fallBackToLiveRead(report, "snapshot_request_refused", error.response.status);
    outcome = "error";
    throw error;
  } finally {
    const now = Date.now();
    for (const [step, stepStartedAt] of unfinished) stepMs[step] = now - stepStartedAt;
    getLogger().info("computer.stopped_file_read", {
      provider: "boat",
      outcome,
      ...report,
      totalMs: now - startedAt,
      stepMs,
      unfinishedSteps:
        unfinished.size + cutOff.size ? [...cutOff, ...unfinished.keys()] : undefined,
    });
  }
}

function cleanTreePath(raw: string): string {
  return raw.replace(/^\/+/, "").replace(/\/+$/, "");
}

function findWorkspaceTreeRoot(entries: readonly SnapshotTreeEntry[]): string | undefined {
  for (const entry of entries) {
    const cleaned = cleanTreePath(entry.path);
    for (const root of WORKSPACE_TREE_ROOTS) {
      if (cleaned === root || cleaned.startsWith(`${root}/`)) return root;
    }
  }
  return undefined;
}

export async function listBoatStoppedFiles(
  client: Pick<BoatSandboxSdk, "get" | "getStop" | "getLatestSandboxSnapshot" | "getSnapshotTree">,
  sandboxId: string,
  directory: string,
  callerSignal: AbortSignal,
  options?: { savedAt?: Date },
): Promise<ComputerFileEntry[] | undefined> {
  const signal = deadlineSignal(STOPPED_READ_TIMEOUT_MS, callerSignal);
  const startedAt = Date.now();
  const stepMs: Partial<Record<Step, number>> = {};
  const unfinished = new Map<Step, number>();
  const cutOff = new Set<Step>();
  const report: { reason?: string; status?: number; count?: number } = {};

  const timed = <T>(step: Step, call: Promise<T>): Promise<T> => {
    unfinished.set(step, Date.now());
    const finish = () => {
      stepMs[step] = Date.now() - (unfinished.get(step) ?? startedAt);
      unfinished.delete(step);
    };
    return call.then(
      (value) => {
        finish();
        return value;
      },
      (error: unknown) => {
        finish();
        if (signal.aborted && !callerSignal.aborted) cutOff.add(step);
        throw error;
      },
    );
  };

  const startAside = <T>(step: Step, call: (signal: AbortSignal) => Promise<T>) => {
    const controller = new AbortController();
    const settled = timed(step, call(anySignal([signal, controller.signal]))).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    return {
      result: async (): Promise<T> => {
        const outcome = await settled;
        if ("error" in outcome) throw outcome.error;
        return outcome.value;
      },
      drop: () => {
        controller.abort();
      },
    };
  };

  let outcome: "listed" | "fallback" | "aborted" | "error" = "error";
  try {
    const latest = startAside("latest", (aside) =>
      client.getLatestSandboxSnapshot({ sandboxId }, { signal: aside }),
    );
    let sandbox: Awaited<ReturnType<SnapshotClient["get"]>>["sandbox"];
    try {
      ({ sandbox } = await timed("get", client.get({ sandboxId }, { signal })));
    } catch (error) {
      latest.drop();
      throw error;
    }
    const { stoppedAt, snapshotCompletedAt, snapshotVerifiedAt, stop } = sandbox;
    const savedAt = options?.savedAt;
    if (
      sandbox.state !== "archived" ||
      sandbox.dataExpiredAt ||
      sandbox.wipePendingUntilRestart ||
      !sandbox.snapshotAvailable ||
      !stoppedAt ||
      !snapshotCompletedAt ||
      stop?.status !== "completed" ||
      !stop.endedAt ||
      stop.endedAt < stoppedAt ||
      (savedAt && savedAt > snapshotCompletedAt)
    ) {
      latest.drop();
      outcome = "fallback";
      return fallBackToLiveRead(report, "unverified_stop");
    }
    const snapshot = (await latest.result()).snapshot;
    if (
      snapshot?.sandboxId !== sandboxId ||
      snapshot.status !== "completed" ||
      snapshot.origin !== "captured" ||
      snapshot.completedAt?.getTime() !== snapshotCompletedAt.getTime()
    ) {
      outcome = "fallback";
      return fallBackToLiveRead(report, "unverified_snapshot");
    }

    const treeAside = startAside("tree", (aside) =>
      client.getSnapshotTree({ snapshotId: snapshot.id }, { signal: aside }),
    );
    let operation: Awaited<ReturnType<SnapshotClient["getStop"]>>["stop"];
    try {
      ({ stop: operation } = await timed(
        "stop",
        client.getStop({ sandboxId, stopId: stop.id }, { signal }),
      ));
    } catch (error) {
      treeAside.drop();
      throw error;
    }
    const verifiedAt = snapshotVerifiedAt ?? snapshotCompletedAt;
    if (
      operation.status !== "completed" ||
      operation.id !== stop.id ||
      !operation.requestedAt ||
      verifiedAt < operation.requestedAt
    ) {
      treeAside.drop();
      outcome = "fallback";
      return fallBackToLiveRead(report, "unverified_snapshot");
    }

    const tree = await treeAside.result();
    if (tree.snapshotId !== snapshot.id || tree.sandboxId !== sandboxId) {
      outcome = "fallback";
      return fallBackToLiveRead(report, "unverified_snapshot");
    }
    if (!tree.treeAvailable) {
      outcome = "fallback";
      return fallBackToLiveRead(report, "tree_unavailable");
    }
    if (tree.truncated) {
      outcome = "fallback";
      return fallBackToLiveRead(report, "tree_truncated");
    }
    const workspaceRoot = findWorkspaceTreeRoot(tree.entries);
    if (!workspaceRoot) {
      outcome = "fallback";
      return fallBackToLiveRead(report, "workspace_not_found");
    }

    const normalizedDir = normalizeWorkspacePath(directory);
    const targetPrefix = normalizedDir ? `${workspaceRoot}/${normalizedDir}` : workspaceRoot;
    const childPrefix = `${targetPrefix}/`;
    const byName = new Map<string, ComputerFileEntry>();
    for (const entry of tree.entries) {
      const cleaned = cleanTreePath(entry.path);
      if (
        entry.kind === "symlink" &&
        (cleaned === targetPrefix ||
          (cleaned.startsWith(`${workspaceRoot}/`) && targetPrefix.startsWith(`${cleaned}/`)))
      ) {
        outcome = "fallback";
        return fallBackToLiveRead(report, "symlink_entry");
      }
      if (!cleaned.startsWith(childPrefix)) continue;
      const rest = cleaned.slice(childPrefix.length);
      if (!rest) continue;
      const slash = rest.indexOf("/");
      if (slash === -1) {
        // Live listing follows symlinks (`find -L`); defer to live listing if a child is a link.
        if (entry.kind === "symlink") {
          outcome = "fallback";
          return fallBackToLiveRead(report, "symlink_entry");
        }
        const entryPath = normalizeWorkspacePath(normalizedDir ? `${normalizedDir}/${rest}` : rest);
        byName.set(rest, {
          path: entryPath,
          kind: entry.kind === "dir" ? "dir" : "file",
          size: entry.size ?? 0,
        });
      } else {
        // Some snapshot trees list only files without explicit parent directory entries.
        const dirName = rest.slice(0, slash);
        if (!byName.has(dirName)) {
          const entryPath = normalizeWorkspacePath(
            normalizedDir ? `${normalizedDir}/${dirName}` : dirName,
          );
          byName.set(dirName, { path: entryPath, kind: "dir", size: 0 });
        }
      }
    }

    const entries = [...byName.values()].sort((a, b) => a.path.localeCompare(b.path));
    outcome = "listed";
    report.count = entries.length;
    return entries;
  } catch (error) {
    if (callerSignal.aborted) outcome = "aborted";
    callerSignal.throwIfAborted();
    outcome = "fallback";
    if (signal.aborted) return fallBackToLiveRead(report, "deadline");
    if (error instanceof BoatApiError)
      return fallBackToLiveRead(report, "snapshot_request_refused", error.response.status);
    outcome = "error";
    throw error;
  } finally {
    const now = Date.now();
    for (const [step, stepStartedAt] of unfinished) stepMs[step] = now - stepStartedAt;
    getLogger().info("computer.stopped_file_list", {
      provider: "boat",
      outcome,
      ...report,
      totalMs: now - startedAt,
      stepMs,
      unfinishedSteps:
        unfinished.size + cutOff.size ? [...cutOff, ...unfinished.keys()] : undefined,
    });
  }
}
