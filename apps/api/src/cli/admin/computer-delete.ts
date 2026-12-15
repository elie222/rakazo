import {
  createAgentHomeStore,
  createRunSandbox,
  GraphileJobPublisher,
  machineCleanupRecords,
  PostgresRealtimeFanout,
  RemoteDiskAgentHomeStore,
  RunJobPublisher,
  RunStarter,
  sandboxKindCapabilities,
} from "@rakazo/adapters";
import { tryRecordAuditEvent } from "@rakazo/db";
import {
  DELETABLE_COMPUTER_SELECT,
  deleteUnusedComputer,
} from "../../computers/computer-deletion.js";
import type { AdminCommand, AdminContext } from "./admin-command.js";
import { AdminCommandError } from "./admin-command.js";

export const computerDeleteCommand: AdminCommand = {
  path: ["computer", "delete"],
  usage: "<computer-id> [--confirm]",
  flags: ["confirm"],
  parse: ([computerId, ...extra], flags) => {
    if (!computerId || extra.length) return null;
    return async (context) => {
      const computer = await context.prisma.computer.findUnique({
        where: { id: computerId },
        select: { ...DELETABLE_COMPUTER_SELECT, userId: true, scope: true, state: true },
      });
      if (!computer) throw new AdminCommandError("No computer has that id");
      if (sandboxKindCapabilities(computer.kind).runsOnUserMachine)
        throw new AdminCommandError(
          "This computer runs on its owner's machine; only cloud computers can be deleted here",
        );
      if (computer.bots.length)
        throw new AdminCommandError(
          `${computer.bots.length} bot(s) still use this computer; move them to another first`,
        );
      if (computer.memberBotId)
        throw new AdminCommandError("A member's private chat with a bot still uses this computer");
      const summary = `${computer.scope} ${computer.kind} computer in Space ${computer.spaceId}, ${computer.state}`;
      if (!flags.confirm)
        return {
          text: `Add --confirm to permanently delete the ${summary}, with its sandbox and saved files.`,
          json: { computerId, deleted: false },
        };
      if (!(await deleteComputer(context, computer)))
        throw new AdminCommandError(
          "The computer changed during deletion; its sandbox and files may already be gone, so check it before retrying",
        );
      const audited = await tryRecordAuditEvent({
        action: "computer.deleted",
        actor: { type: "system", label: "operator" },
        spaceId: computer.spaceId,
        target: { type: "computer", id: computer.id },
      });
      return {
        text: audited
          ? "Computer deleted."
          : "Computer deleted, but its audit log entry could not be recorded.",
        json: { computerId, deleted: true, audited },
      };
    };
  },
};

async function deleteComputer(
  { env, pool, prisma, secrets, signal, useJobs }: AdminContext,
  computer: Parameters<typeof deleteUnusedComputer>[1] & { userId: string },
) {
  const realtime = new PostgresRealtimeFanout({
    connectionString: env.realtimeDatabaseUrl,
    publisher: pool,
  });
  const starter = new RunStarter(realtime);
  const jobs = new RunJobPublisher(prisma, new GraphileJobPublisher(pool, prisma), starter);
  useJobs?.(jobs);
  try {
    const home = createAgentHomeStore(env.dataDir, prisma, process.env, {
      saveLimits: env.workspaceSaveLimits,
      pool: pool,
    });
    const sandbox = await createRunSandbox(env.sandboxProvider, {
      ...env.sandboxOptions,
      supervisorUrl: env.sandboxSupervisorUrl,
      supervisorToken: env.sandboxSupervisorToken,
      dataDir: env.dataDir,
      prisma,
      secrets,
      unreferencedMachines: machineCleanupRecords(jobs),
      remoteDiskHome: home instanceof RemoteDiskAgentHomeStore ? home : undefined,
    });
    return await deleteUnusedComputer(
      {
        prisma,
        sandbox,
        home,
        dataDir: env.dataDir,
      },
      computer,
      {
        operationId: "admin.computer.delete",
        traceId: "admin.computer.delete",
        spaceId: computer.spaceId,
        userId: computer.userId,
        signal,
      },
    );
  } finally {
    await starter.stop();
    await jobs.close();
    await realtime.close();
  }
}
