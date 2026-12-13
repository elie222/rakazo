import { readFile } from "node:fs/promises";
import {
  allowComputerEgress,
  checkSandboxHost,
  createAgentHomeStore,
  createRunSandbox,
  GraphileJobPublisher,
  listPlacements,
  listSandboxHosts,
  MAX_EGRESS_TTL_SECONDS,
  machineCleanupRecords,
  observeComputerEgressIp,
  PostgresRealtimeFanout,
  parseEgressDestination,
  placeBot,
  placedComputerOf,
  probeComputerEgress,
  RemoteDiskAgentHomeStore,
  RunJobPublisher,
  RunStarter,
  readClusterEvents,
  readComputerEgress,
  registerSandboxHost,
  removeSandboxHost,
  revokeComputerEgress,
  SandboxHostClients,
  sandboxHostsOf,
} from "@rakazo/adapters";
import { createThreadEvents, runAsSystem } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { z } from "zod";
import {
  destroyPlacedComputer,
  startPlacedComputer,
  stopPlacedComputer,
} from "../../cluster/cluster-lifecycle.js";
import type { AdminCommand, AdminContext, AdminResult } from "./admin-command.js";
import { AdminCommandError } from "./admin-command.js";

/**
 * Operator commands for sandbox hosts (docs/self-host-sandbox-hosts.md): the host registry,
 * placing bots on hosts, their computers' lifecycle and egress, the cluster event log, and
 * applying a fleet file.
 */

const OPERATOR = "operator";

type ClusterRuntime = Awaited<ReturnType<typeof openClusterRuntime>>;

async function openClusterRuntime(context: AdminContext) {
  const { env, pool, prisma, secrets, useJobs } = context;
  const realtime = new PostgresRealtimeFanout({
    connectionString: env.realtimeDatabaseUrl,
    publisher: pool,
  });
  const starter = new RunStarter(realtime);
  const jobs = new RunJobPublisher(prisma, new GraphileJobPublisher(pool, prisma), starter);
  useJobs?.(jobs);
  const home = createAgentHomeStore(env.dataDir, prisma, process.env, env.workspaceSaveLimits);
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
  const hosts = sandboxHostsOf(sandbox) ?? new SandboxHostClients(prisma, secrets);
  return {
    prisma,
    sandbox,
    hosts,
    home,
    jobs,
    events: createThreadEvents(prisma, realtime),
    dataDir: env.dataDir,
    async close() {
      await starter.stop();
      await jobs.close();
      await realtime.close();
    },
  };
}

async function withRuntime<T>(
  context: AdminContext,
  work: (runtime: ClusterRuntime) => Promise<T>,
) {
  const runtime = await openClusterRuntime(context);
  try {
    return await work(runtime);
  } finally {
    await runtime.close();
  }
}

/** A bot by id, or by exact name when only one bot has it. */
async function resolveBot(context: AdminContext, ref: string, spaceId?: string) {
  const bots = await runAsSystem("find a bot for an operator", () =>
    context.prisma.bot.findMany({
      where: {
        OR: [{ id: ref }, { name: ref }],
        archivedAt: null,
        ...(spaceId ? { spaceId } : {}),
      },
      select: { id: true, name: true, spaceId: true },
    }),
  );
  const exact = bots.find((bot) => bot.id === ref);
  if (exact) return exact;
  if (bots.length === 1) return bots[0]!;
  throw new AdminCommandError(
    bots.length ? `${bots.length} bots are named ${ref}; use its id` : `No bot is named ${ref}`,
  );
}

function result(text: string, json: Record<string, unknown>): AdminResult {
  return { text, json };
}

async function readStdin() {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8").trim();
}

function parseLabels(words: readonly string[]) {
  const labels: Record<string, string> = {};
  for (const word of words) {
    const [key, ...rest] = word.split("=");
    if (!key || rest.length === 0) return null;
    labels[key] = rest.join("=");
  }
  return labels;
}

const clusterHostAddCommand: AdminCommand = {
  path: ["cluster", "host", "add"],
  usage: "<name> <supervisor-url> [label=value...] --token-stdin",
  flags: ["token-stdin"],
  parse: ([name, supervisorUrl, ...rest], flags) => {
    const labels = parseLabels(rest);
    if (!name || !supervisorUrl || !labels) return null;
    return async (context) => {
      // Read from stdin so the token never appears in a process list or shell history.
      const token = flags["token-stdin"] ? await readStdin() : undefined;
      const host = await registerSandboxHost(
        { prisma: context.prisma, secrets: context.secrets },
        { name, supervisorUrl, token, labels: rest.length ? labels : undefined },
        OPERATOR,
      );
      const status = await checkSandboxHost(
        { prisma: context.prisma, hosts: new SandboxHostClients(context.prisma, context.secrets) },
        host,
      );
      return result(`Host ${name} registered (${status}).`, { name, status });
    };
  },
};

const clusterHostListCommand: AdminCommand = {
  path: ["cluster", "host", "list"],
  usage: "",
  flags: [],
  parse: (args) =>
    args.length
      ? null
      : async (context) => {
          const hosts = await listSandboxHosts(context.prisma);
          const lines = hosts.map(
            (host) =>
              `${host.name}\t${host.status}\t${host.supervisorUrl}\t${host.computers} computer(s)\t${Object.entries(
                host.labels,
              )
                .map(([key, value]) => `${key}=${value}`)
                .join(",")}${host.lastError ? `\t${host.lastError}` : ""}`,
          );
          return result(lines.join("\n") || "No sandbox hosts.", { hosts });
        },
};

const clusterHostCheckCommand: AdminCommand = {
  path: ["cluster", "host", "check"],
  usage: "",
  flags: [],
  parse: (args) =>
    args.length
      ? null
      : async (context) => {
          const deps = {
            prisma: context.prisma,
            hosts: new SandboxHostClients(context.prisma, context.secrets),
          };
          const hosts = await runAsSystem("list sandbox hosts", () =>
            context.prisma.sandboxHost.findMany({ orderBy: { name: "asc" } }),
          );
          const statuses = await Promise.all(
            hosts.map(async (host) => ({
              name: host.name,
              status: await checkSandboxHost(deps, host),
            })),
          );
          return result(statuses.map((host) => `${host.name}\t${host.status}`).join("\n"), {
            hosts: statuses,
          });
        },
};

const clusterHostRemoveCommand: AdminCommand = {
  path: ["cluster", "host", "remove"],
  usage: "<name>",
  flags: [],
  parse: ([name, ...extra]) =>
    !name || extra.length
      ? null
      : async (context) => {
          await removeSandboxHost(context, name, OPERATOR);
          return result(`Host ${name} removed.`, { name });
        },
};

const clusterPlaceCommand: AdminCommand = {
  path: ["cluster", "place"],
  usage: "<bot> <host>",
  flags: [],
  parse: ([botRef, hostName, ...extra]) =>
    !botRef || !hostName || extra.length
      ? null
      : (context) =>
          withRuntime(context, async (runtime) => {
            const bot = await resolveBot(context, botRef);
            const placed = await placeBot(runtime, { botId: bot.id, hostName, actor: OPERATOR });
            return result(
              placed.changed
                ? `${bot.name} placed on ${hostName}.`
                : `${bot.name} is already on ${hostName}.`,
              { botId: bot.id, host: hostName, ...placed },
            );
          }),
};

const clusterStatusCommand: AdminCommand = {
  path: ["cluster", "status"],
  usage: "[--live]",
  flags: ["live"],
  parse: (args, flags) =>
    args.length
      ? null
      : async (context) => {
          const placements = await listPlacements(
            {
              prisma: context.prisma,
              hosts: new SandboxHostClients(context.prisma, context.secrets),
            },
            { live: flags.live },
          );
          const at = new Date().toISOString();
          const lines = placements.map((row) =>
            [
              row.botName,
              row.host,
              row.computerId,
              row.state,
              row.egressIp ?? "-",
              `${row.liveGrants} grant(s)`,
            ].join("\t"),
          );
          return result(
            [`# ${at}`, "bot\thost\tcomputer\tstate\tegress-ip\tegress", ...lines].join("\n"),
            {
              at,
              placements,
            },
          );
        },
};

function lifecycleCommand(
  word: "start" | "stop" | "destroy",
  run: (runtime: ClusterRuntime, botId: string) => Promise<Record<string, unknown>>,
): AdminCommand {
  return {
    path: ["cluster", word],
    usage: "<bot>",
    flags: [],
    parse: ([botRef, ...extra]) =>
      !botRef || extra.length
        ? null
        : (context) =>
            withRuntime(context, async (runtime) => {
              const bot = await resolveBot(context, botRef);
              const done = await run(runtime, bot.id);
              return result(`${bot.name}: ${word} done.`, { botId: bot.id, ...done });
            }),
  };
}

const clusterStartCommand = lifecycleCommand("start", startPlacedComputer);
const clusterStopCommand = lifecycleCommand("stop", stopPlacedComputer);
const clusterDestroyCommand = lifecycleCommand("destroy", destroyPlacedComputer);

const clusterEgressAllowCommand: AdminCommand = {
  path: ["cluster", "egress", "allow"],
  usage: "<bot> <ttl-seconds> <destination...> [--dns]",
  flags: ["dns"],
  parse: ([botRef, ttl, ...destinations], flags) => {
    const ttlSeconds = Number(ttl);
    if (!botRef || !Number.isFinite(ttlSeconds) || destinations.length === 0) return null;
    return (context) =>
      withRuntime(context, async (runtime) => {
        const bot = await resolveBot(context, botRef);
        const computer = await placedComputerOf(context.prisma, bot.id);
        const { grant } = await allowComputerEgress(runtime, {
          computerId: computer.id,
          destinations: destinations.map(parseEgressDestination),
          ttlSeconds,
          source: "operator",
          actor: OPERATOR,
          dns: flags.dns,
        });
        return result(
          `Opened for ${bot.name} until ${grant.expiresAt.toISOString()} (${grant.id}).`,
          {
            botId: bot.id,
            grantId: grant.id,
            expiresAt: grant.expiresAt.toISOString(),
          },
        );
      });
  },
};

const clusterEgressRevokeCommand: AdminCommand = {
  path: ["cluster", "egress", "revoke"],
  usage: "<bot> [grant-id]",
  flags: [],
  parse: ([botRef, grantId, ...extra]) =>
    !botRef || extra.length
      ? null
      : (context) =>
          withRuntime(context, async (runtime) => {
            const bot = await resolveBot(context, botRef);
            const computer = await placedComputerOf(context.prisma, bot.id);
            const closed = await revokeComputerEgress(runtime, {
              computerId: computer.id,
              grantId,
              actor: OPERATOR,
            });
            return result(`Closed ${closed} grant(s) for ${bot.name}.`, { botId: bot.id, closed });
          }),
};

const clusterEgressShowCommand: AdminCommand = {
  path: ["cluster", "egress", "show"],
  usage: "<bot>",
  flags: [],
  parse: ([botRef, ...extra]) =>
    !botRef || extra.length
      ? null
      : (context) =>
          withRuntime(context, async (runtime) => {
            const bot = await resolveBot(context, botRef);
            const computer = await placedComputerOf(context.prisma, bot.id);
            const { grants, enforced } = await readComputerEgress(runtime, computer.id);
            const view = grants.map((grant) => ({
              id: grant.id,
              source: grant.source,
              destinations: grant.destinations,
              expiresAt: grant.expiresAt.toISOString(),
              runId: grant.runId,
            }));
            const rules =
              enforced && "rules" in enforced ? enforced.rules : enforced ? [enforced.error] : [];
            return result(
              [
                ...view.map(
                  (grant) =>
                    `${grant.id}\t${grant.source}\t${JSON.stringify(grant.destinations)}\tuntil ${grant.expiresAt}`,
                ),
                "# enforced on host:",
                ...rules,
              ].join("\n"),
              { botId: bot.id, grants: view, enforced },
            );
          }),
};

const clusterEgressObserveCommand: AdminCommand = {
  path: ["cluster", "egress", "observe"],
  usage: "<bot> <echo-url>",
  flags: [],
  parse: ([botRef, echoUrl, ...extra]) =>
    !botRef || !echoUrl || extra.length
      ? null
      : (context) =>
          withRuntime(context, async (runtime) => {
            const bot = await resolveBot(context, botRef);
            const computer = await placedComputerOf(context.prisma, bot.id);
            const address = await observeComputerEgressIp(runtime, {
              computerId: computer.id,
              echoUrl,
              actor: OPERATOR,
            });
            return result(`${bot.name} egresses from ${address}.`, {
              botId: bot.id,
              egressIp: address,
            });
          }),
};

const clusterEgressProbeCommand: AdminCommand = {
  path: ["cluster", "egress", "probe"],
  usage: "<bot> <host:port>",
  flags: [],
  parse: ([botRef, destination, ...extra]) =>
    !botRef || !destination || extra.length
      ? null
      : (context) =>
          withRuntime(context, async (runtime) => {
            const bot = await resolveBot(context, botRef);
            const computer = await placedComputerOf(context.prisma, bot.id);
            const probe = await probeComputerEgress(runtime, {
              computerId: computer.id,
              destination,
            });
            return result(
              `${bot.name} -> ${destination}: ${probe.reachable ? "REACHABLE" : "BLOCKED"}`,
              { botId: bot.id, destination, ...probe },
            );
          }),
};

function eventLine(event: Awaited<ReturnType<typeof readClusterEvents>>[number]) {
  return [
    event.seq.toString(),
    event.at.toISOString(),
    event.action,
    event.hostName ?? "-",
    event.botId ?? "-",
    event.computerId ?? "-",
    event.egressIp ?? "-",
    event.destinations ? JSON.stringify(event.destinations) : "-",
    event.actor ?? "-",
    event.runId ?? "-",
  ].join("\t");
}

function eventJson(event: Awaited<ReturnType<typeof readClusterEvents>>[number]) {
  return { ...event, seq: event.seq.toString(), at: event.at.toISOString() };
}

const clusterEventsCommand: AdminCommand = {
  path: ["cluster", "events"],
  usage: "[after-seq] [--follow]",
  flags: ["follow"],
  parse: ([after, ...extra], flags) => {
    if (extra.length || (after !== undefined && !/^\d+$/.test(after))) return null;
    return async (context) => {
      let cursor = after === undefined ? undefined : BigInt(after);
      const read = async () => {
        const events = await readClusterEvents(context.prisma, { after: cursor });
        if (events.length) cursor = events.at(-1)!.seq;
        return events;
      };
      const first = await read();
      if (!flags.follow) {
        return result(first.map(eventLine).join("\n"), { events: first.map(eventJson) });
      }
      // Follow: print as the log grows, woken by its NOTIFY rather than by polling.
      const print = (events: typeof first) => {
        for (const event of events)
          process.stdout.write(
            `${flags.json ? JSON.stringify(eventJson(event)) : eventLine(event)}\n`,
          );
      };
      print(first);
      const client = await context.pool.connect();
      let draining = Promise.resolve();
      client.on("notification", () => {
        draining = draining.then(async () => print(await read()));
      });
      await client.query("LISTEN cluster_events");
      await new Promise<void>((resolve) => {
        process.once("SIGINT", resolve);
        process.once("SIGTERM", resolve);
        context.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      await bestEffort(
        "stop following the cluster event log",
        client.query("UNLISTEN cluster_events"),
      );
      client.release();
      return result("", {});
    };
  },
};

/**
 * A fleet file: the hosts' placements and each bot's baseline egress, applied idempotently.
 * Hosts themselves are registered with `cluster host add`, which takes their tokens.
 */
const FleetSchema = z.object({
  agents: z.array(
    z.object({
      bot: z.string().min(1),
      spaceId: z.string().optional(),
      host: z.string().min(1),
      egress: z
        .object({
          /** Destinations open whenever the computer runs; empty means none. */
          baseline: z.array(z.string()).default([]),
          dns: z.boolean().optional(),
        })
        .default({ baseline: [] }),
    }),
  ),
});

const clusterApplyCommand: AdminCommand = {
  path: ["cluster", "apply"],
  usage: "<fleet.json>",
  flags: [],
  parse: ([file, ...extra]) =>
    !file || extra.length
      ? null
      : (context) =>
          withRuntime(context, async (runtime) => {
            let fleet: z.infer<typeof FleetSchema>;
            try {
              fleet = FleetSchema.parse(JSON.parse(await readFile(file, "utf8")));
            } catch (error) {
              throw new AdminCommandError(`The fleet file is not valid: ${String(error)}`);
            }
            const applied: Array<Record<string, unknown>> = [];
            for (const agent of fleet.agents) {
              const bot = await resolveBot(context, agent.bot, agent.spaceId);
              const placed = await placeBot(runtime, {
                botId: bot.id,
                hostName: agent.host,
                actor: `${OPERATOR}:apply`,
              });
              const computer = await placedComputerOf(context.prisma, bot.id);
              const destinations = agent.egress.baseline.map(parseEgressDestination);
              const current = await runAsSystem("read baseline grants", () =>
                context.prisma.computerEgressGrant.findMany({
                  where: {
                    computerId: computer.id,
                    source: "baseline",
                    revokedAt: null,
                    expiresAt: { gt: new Date() },
                  },
                }),
              );
              const same =
                current.length === 1 &&
                JSON.stringify(current[0]!.destinations) === JSON.stringify(destinations) &&
                current[0]!.dns === (agent.egress.dns ?? false);
              if (!same) {
                for (const grant of current)
                  await revokeComputerEgress(runtime, {
                    computerId: computer.id,
                    grantId: grant.id,
                    actor: `${OPERATOR}:apply`,
                    reason: "baseline replaced",
                  });
                if (destinations.length)
                  await allowComputerEgress(runtime, {
                    computerId: computer.id,
                    destinations,
                    ttlSeconds: MAX_EGRESS_TTL_SECONDS,
                    source: "baseline",
                    dns: agent.egress.dns,
                    actor: `${OPERATOR}:apply`,
                    reason: "fleet baseline",
                  });
              }
              applied.push({
                bot: bot.name,
                botId: bot.id,
                host: agent.host,
                placed: placed.changed,
                baselineChanged: !same,
              });
            }
            return result(
              applied
                .map(
                  (entry) =>
                    `${entry.bot}\t${entry.host}\tplaced:${entry.placed}\tbaseline:${entry.baselineChanged}`,
                )
                .join("\n"),
              { applied },
            );
          }),
};

export const CLUSTER_COMMANDS: readonly AdminCommand[] = [
  clusterApplyCommand,
  clusterDestroyCommand,
  clusterEgressAllowCommand,
  clusterEgressObserveCommand,
  clusterEgressProbeCommand,
  clusterEgressRevokeCommand,
  clusterEgressShowCommand,
  clusterEventsCommand,
  clusterHostAddCommand,
  clusterHostCheckCommand,
  clusterHostListCommand,
  clusterHostRemoveCommand,
  clusterPlaceCommand,
  clusterStartCommand,
  clusterStatusCommand,
  clusterStopCommand,
];
