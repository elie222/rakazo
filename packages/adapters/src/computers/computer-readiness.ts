import type { AdapterContext, ComputerRef, SandboxProvider } from "@rakazo/adapter-kit";
import { abortableDelay, isRetryableError, pollUntil } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { BOOT_CLAIM_STALE_MS } from "./computer-execution-lease.js";

const BOOT_WAIT_ATTEMPTS = 40;
const BOOT_WAIT_MS = 250;
const SUSPEND_WAIT_MS = 500;
const RUNNING_CHECK_RETRY_MS = [250, 750];

/**
 * Whether the provider confirms this reference is running. A status it still cannot read after
 * short retries is not a confirmation, so the caller reconnects as it did before the check.
 */
export async function confirmedRunning(
  sandbox: SandboxProvider,
  ref: ComputerRef,
  context: AdapterContext,
): Promise<boolean | undefined> {
  for (let attempt = 0; ; attempt++) {
    try {
      const running = await sandbox.isRunning?.(ref, { ...context, forExecution: true });
      // Some status reads ignore the signal and answer after the run was cancelled.
      context.signal.throwIfAborted();
      return running;
    } catch (error) {
      context.signal.throwIfAborted();
      const wait = RUNNING_CHECK_RETRY_MS[attempt];
      if (wait === undefined || !isRetryableError(error)) {
        getLogger().warn("computer.running_check", { provider: ref.kind, error });
        return undefined;
      }
      await abortableDelay(wait, context.signal);
    }
  }
}

export async function waitForComputerReady(
  prisma: PrismaClient,
  computerId: string,
  context: AdapterContext,
) {
  for (let attempt = 0; attempt < BOOT_WAIT_ATTEMPTS; attempt += 1) {
    if (context.signal.aborted) {
      throw context.signal.reason ?? new Error("computer boot aborted");
    }
    const current = await prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
    if (current.state === "running" && current.providerRef) return current;
    if (current.state !== "booting" && current.state !== "suspending") return current;
    await new Promise((resolve) => setTimeout(resolve, BOOT_WAIT_MS));
  }
  return prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
}

/**
 * The row once a live suspend has finished or turned back, or null when its claim is abandoned
 * first. Writes that leave the claim in place, such as recording a save's revision or renewing
 * control, also move updatedAt, so only a state change ends the wait.
 */
export async function waitForSuspendToSettle(
  prisma: PrismaClient,
  suspending: { id: string; updatedAt: Date },
  context: AdapterContext,
) {
  return pollUntil(
    async () => {
      const current = await prisma.computer.findUniqueOrThrow({ where: { id: suspending.id } });
      return current.state === "suspending" ? undefined : current;
    },
    {
      intervalMs: SUSPEND_WAIT_MS,
      timeoutMs: suspending.updatedAt.getTime() + BOOT_CLAIM_STALE_MS - Date.now(),
      signal: context.signal,
      onTimeout: () => null,
    },
  );
}
