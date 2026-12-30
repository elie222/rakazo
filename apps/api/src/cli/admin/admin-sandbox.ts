import type { AgentHomeStore, SandboxProvider } from "@rakazo/adapter-kit";
import {
  createAgentHomeStore,
  createRunSandbox,
  GraphileJobPublisher,
  machineCleanupRecords,
  PostgresRealtimeFanout,
  RemoteDiskAgentHomeStore,
  RunJobPublisher,
  RunStarter,
} from "@rakazo/adapters";
import type { AdminContext } from "./admin-command.js";

type AdminSandboxRuntime = {
  realtime: PostgresRealtimeFanout;
  jobs: RunJobPublisher;
  home: AgentHomeStore;
  sandbox: SandboxProvider;
};

/** Builds the job publisher, home store, and sandbox provider an admin teardown needs, then closes them. */
export async function withAdminSandbox<T>(
  { env, pool, prisma, secrets, useJobs }: AdminContext,
  work: (runtime: AdminSandboxRuntime) => Promise<T>,
): Promise<T> {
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
      pool,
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
    return await work({ realtime, jobs, home, sandbox });
  } finally {
    await starter.stop();
    await jobs.close();
    await realtime.close();
  }
}
