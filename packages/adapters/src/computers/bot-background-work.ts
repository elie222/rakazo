import type { AdapterContext, SandboxProvider } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { BACKGROUND_WORK_MARKER_PREFIX, cancelComputerRunWork } from "./computer-idle.js";
import { withCleanupDeadline } from "./computer-workspace.js";
import { LINUX_BACKGROUND_HOLDERS } from "./linux-background-holders.js";
import { sandboxKindCapabilities } from "./sandbox/sandbox-kind-capabilities.js";
import { toComputerRef } from "./screens/computer-support.js";

const STOP_BUDGET_MS = 10_000;
const LIST_BACKGROUND_WORK = [
  `prefix="${BACKGROUND_WORK_MARKER_PREFIX}$1-"`,
  LINUX_BACKGROUND_HOLDERS,
  "linux_background_holders --markers",
].join("\n");
/** What follows a marker's prefix: `<run id>-<launch uuid>`, and ` (deleted)` once its file is gone. */
const MARKER_RUN_ID = /^(.+)-[\da-f-]{36}(?: \(deleted\))?$/;

type Deps = { prisma: PrismaClient; sandbox: SandboxProvider };

/**
 * Stop the background commands a bot's runs left on running Team Computers, which would
 * otherwise outlive it. Call while its runs are still in the database.
 */
export async function stopBotBackgroundWork(
  deps: Deps,
  bot: { id: string; spaceId: string },
  context: AdapterContext,
  options?: { excludeRunId?: string },
): Promise<void> {
  const label = "stop a removed bot's background work";
  await bestEffort(
    label,
    withCleanupDeadline(
      { ...context, botId: bot.id, screenLeaseId: undefined },
      STOP_BUDGET_MS,
      async (cleanupContext) => {
        const computers = await deps.prisma.computer.findMany({
          where: {
            spaceId: bot.spaceId,
            scope: "team",
            state: "running",
            providerRef: { not: null },
            // A Space being deleted takes its computers with it.
            space: { deletingAt: null },
          },
        });
        await Promise.all(
          computers.map((computer) =>
            bestEffort(
              label,
              stopOnComputer(deps, bot.id, computer, cleanupContext, options?.excludeRunId),
            ),
          ),
        );
      },
    ),
  );
}

async function stopOnComputer(
  deps: Deps,
  botId: string,
  computer: Parameters<typeof toComputerRef>[0] & { id: string },
  context: AdapterContext,
  excludeRunId?: string,
) {
  // Native shells leave no markers.
  if (sandboxKindCapabilities(computer.kind).nativeShell) return;
  const ref = toComputerRef(computer);
  // The provider may have put it to sleep since, and a command would wake it.
  if (!(await deps.sandbox.isRunning?.(ref, context))) return;
  const argv = ["bash", "-c", LIST_BACKGROUND_WORK, "rakazo-list-background-work", computer.id];
  let markers = "";
  for await (const event of deps.sandbox.execute(ref, { argv, timeoutMs: 5_000 }, context)) {
    if (event.type === "stdout") markers += event.data;
  }
  const prefix = `${BACKGROUND_WORK_MARKER_PREFIX}${computer.id}-`;
  const runIds = new Set(
    markers
      .split("\n")
      .flatMap((marker) => MARKER_RUN_ID.exec(marker.slice(prefix.length))?.[1] ?? []),
  );
  if (excludeRunId) runIds.delete(excludeRunId);
  if (runIds.size === 0) return;
  // Any bot on the computer can name a file there, so only this bot's own runs go further.
  const runs = await deps.prisma.run.findMany({
    where: { botId, id: { in: [...runIds] } },
    select: { id: true },
  });
  await Promise.all(
    runs.map((run) => cancelComputerRunWork(deps.sandbox, ref, computer.id, run.id, context)),
  );
}
