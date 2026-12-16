import type { LocalComputerSizing } from "@rakazo/adapter-kit";
import { ComputerScreenUnavailableError, sandboxKindCapabilities } from "@rakazo/adapters";
import type { LocalComputerResources } from "@rakazo/contracts";
import { ClientError, requestDeadline, withAbort } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { readLocalComputerResources } from "@rakazo/db";

type ScreenTimeoutSeconds = LocalComputerResources["screenTimeoutSeconds"];

/**
 * Connects a screen with the effective timeout for a local computer. Providers may ignore
 * cancellation or answer after the deadline; stop waiting either way and write nothing late.
 */
export async function connectScreenWithLocalDeadline<T>({
  prisma,
  computer,
  sizing,
  signal,
  connect,
  onError,
}: {
  prisma: PrismaClient;
  computer: { id: string; scope: string; kind: string };
  sizing?: LocalComputerSizing;
  signal?: AbortSignal;
  connect: (signal: AbortSignal | undefined) => Promise<T>;
  onError: (error: unknown) => Promise<unknown>;
}): Promise<{ session: T | null; screenTimeoutSeconds: ScreenTimeoutSeconds | undefined }> {
  let screenTimeoutSeconds: ScreenTimeoutSeconds | undefined;
  let deadline: ReturnType<typeof requestDeadline> | null = null;
  if (sandboxKindCapabilities(computer.kind).localResources === true) {
    screenTimeoutSeconds = (
      await readLocalComputerResources(prisma, { id: computer.id, scope: computer.scope }, sizing)
    ).effective.screenTimeoutSeconds;
    deadline = requestDeadline(
      screenTimeoutSeconds * 1000,
      `The computer screen timed out after ${screenTimeoutSeconds} seconds. Try again.`,
      signal,
    );
  }
  try {
    const session = await withAbort(connect(deadline?.signal), deadline?.signal);
    return { session, screenTimeoutSeconds };
  } catch (error) {
    if (deadline?.signal.aborted && !signal?.aborted) {
      throw new ClientError(
        "CONFLICT",
        deadline.signal.reason instanceof Error
          ? deadline.signal.reason.message
          : "The computer screen timed out.",
      );
    }
    if (error instanceof ComputerScreenUnavailableError) {
      throw new ClientError("CONFLICT", error.message);
    }
    await onError(error);
    return { session: null, screenTimeoutSeconds };
  } finally {
    deadline?.dispose();
  }
}
