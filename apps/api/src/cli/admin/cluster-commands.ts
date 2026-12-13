import { readFile } from "node:fs/promises";
import type { AgentHomeStore, SandboxProvider } from "@rakazo/adapter-kit";
import {
  allowComputerEgress,
  CLUSTER_EVENTS_PAGE,
  checkSandboxHost,
  listPlacements,
  listSandboxHosts,
  MAX_EGRESS_TTL_SECONDS,
  observeComputerEgressIp,
  parseEgressDestination,
  placeBot,
  placedComputerOf,
  probeComputerEgress,
  readClusterEvents,
  readComputerEgress,
  registerSandboxHost,
  removeSandboxHost,
  revokeComputerEgress,
  SandboxHostClients,
  sandboxHostsOf,
} from "@rakazo/adapters";
import { runAsSystem } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { z } from "zod";
import type { AdminCommand, AdminContext, AdminResult } from "./admin-command.js";
import { AdminCommandError } from "./admin-command.js";
import { withAdminSandbox } from "./admin-runtime.js";

/**
 * Operator commands for sandbox hosts (docs/self-host-sandbox-hosts.md): the host registry,
 * placing bots on hosts, their egress, the cluster event log, and applying a fleet file.
 * Starting, stopping and deleting a placed computer go through the app as for any computer.
 */

const OPERATOR = "operator";
const FOLLOW_LOOKBACK = 100n;

/**
 * Text that came from outside the operator (a bot's name, a host's error) with control
 * characters a terminal would act on replaced.
 */
function shown(text: string) {
  return Array.from(text, (char) => {
    const code = char.codePointAt(0)!;
    return code < 0x20 || (code >= 0x7f && code < 0xa0) ? "\uFFFD" : char;
  }).join("");
}

interface ClusterRuntime {
  prisma: AdminContext["prisma"];
  sandbox: SandboxProvider;
  home: AgentHomeStore;
  hosts: SandboxHostClients;
}

/**
 * The deployment's sandbox, with the sandbox-host router in front of it. Placing a bot needs that
 * router: without it (the desktop or fake provider) a placed bot would start on this machine.
 */
function withRuntime<T>(context: AdminContext, work: (runtime: ClusterRuntime) => Promise<T>) {
  return withAdminSandbox(context, ({ sandbox, home }) =>
    work({
      prisma: context.prisma,
      sandbox,
      home,
      hosts: sandboxHostsOf(sandbox) ?? new SandboxHostClients(context.secrets),
    }),
  );
}

/** Placing needs the router: without it (desktop or fake provider) a placed bot runs here. */
function assertRoutesToHosts(runtime: ClusterRuntime) {
  if (!sandboxHostsOf(runtime.sandbox))
    throw new AdminCommandError(
      "This deployment's computer provider does not run computers on sandbox hosts.",
    );
}

/** Host clients alone, for commands that never touch a computer through the deployment. */
function egressDeps(context: AdminContext) {
  return { prisma: context.prisma, hosts: new SandboxHostClients(context.secrets) };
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

const clusterHostAddCommand: AdminCommand = {
  path: ["cluster", "host", "add"],
  usage: "<name> <supervisor-url> --token-stdin",
  flags: ["token-stdin"],
  parse: ([name, supervisorUrl, ...extra], flags) => {
    if (!name || !supervisorUrl || extra.length) return null;
    return async (context) => {
      // Read from stdin so the token never appears in a process list or shell history.
      const token = flags["token-stdin"] ? await readStdin() : undefined;
      const host = await registerSandboxHost(
        { prisma: context.prisma, secrets: context.secrets },
        { name, supervisorUrl, token },
        OPERATOR,
      );
      const status = await checkSandboxHost(egressDeps(context), host);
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
              `${host.name}\t${host.status}\t${host.supervisorUrl}\t${host.computers} computer(s)${host.lastError ? `\t${shown(host.lastError)}` : ""}`,
          );
          return result(lines.join("\n") || "No sandbox hosts.", { hosts });
        },
};

const clusterHostRemoveCommand: AdminCommand = {
  path: ["cluster", "host", "remove"],
  usage: "<name> [--force]",
  flags: ["force"],
  parse: ([name, ...extra], flags) =>
    !name || extra.length
      ? null
      : async (context) => {
          const { abandoned } = await removeSandboxHost(context, name, OPERATOR, {
            abandonLeftBehind: Boolean(flags.force),
          });
          return result(
            abandoned
              ? `Host ${name} removed; ${abandoned} machine(s) left on it must be deleted there by hand.`
              : `Host ${name} removed.`,
            { name, abandoned },
          );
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
            assertRoutesToHosts(runtime);
            const bot = await resolveBot(context, botRef);
            const placed = await placeBot(runtime, { botId: bot.id, hostName, actor: OPERATOR });
            return result(
              placed.changed
                ? `${shown(bot.name)} placed on ${hostName}.`
                : `${shown(bot.name)} is already on ${hostName}.`,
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
          const placements = await listPlacements(egressDeps(context), { live: flags.live });
          const at = new Date().toISOString();
          const lines = placements.map((row) =>
            [
              shown(row.botName),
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
          `Opened for ${shown(bot.name)} until ${grant.expiresAt.toISOString()} (${grant.id}).`,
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
    // An empty id (an unset variable in a script) must not mean "every grant".
    !botRef || grantId?.trim() === "" || extra.length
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
            return result(`Closed ${closed} grant(s) for ${shown(bot.name)}.`, {
              botId: bot.id,
              closed,
            });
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
            return result(`${shown(bot.name)} egresses from ${address}.`, {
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
              `${shown(bot.name)} -> ${destination}: ${probe.reachable ? "REACHABLE" : "BLOCKED"}`,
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
      let cursor = after === undefined ? 0n : BigInt(after);
      const seen = new Set<bigint>();
      // Sequence numbers are taken at insert but commit in any order, so a follower looks back
      // a little on each read and skips what it has already printed.
      const floor = cursor;
      const read = async (lookback = 0n) => {
        const events: Awaited<ReturnType<typeof readClusterEvents>> = [];
        // Never before where the operator asked to start.
        let from = cursor - lookback;
        if (from < floor) from = floor;
        // Every page waiting, not just the first: a backlog prints before the follow starts.
        for (;;) {
          const page = await readClusterEvents(context.prisma, from);
          for (const event of page) {
            if (seen.has(event.seq)) continue;
            seen.add(event.seq);
            events.push(event);
            if (event.seq > cursor) cursor = event.seq;
          }
          if (page.length < CLUSTER_EVENTS_PAGE) break;
          from = page.at(-1)!.seq;
        }
        for (const seq of seen) if (seq < cursor - FOLLOW_LOOKBACK) seen.delete(seq);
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
      const wake = () => {
        // A failed read is reported and the next wake reads again from the same cursor.
        draining = draining
          .then(async () => print(await read(FOLLOW_LOOKBACK)))
          .catch((error) => {
            process.stderr.write(`cluster events: ${String(error)}\n`);
          });
      };
      client.on("notification", wake);
      await client.query("LISTEN cluster_events");
      // Anything committed between the first read and LISTEN notified no one here.
      wake();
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
          baseline: z.array(z.string()).max(64).default([]),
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
            assertRoutesToHosts(runtime);
            let fleet: z.infer<typeof FleetSchema>;
            let baselines: ReturnType<typeof parseEgressDestination>[][];
            try {
              fleet = FleetSchema.parse(JSON.parse(await readFile(file, "utf8")));
              // Every destination is checked before anything changes, so a bad file moves no bot.
              baselines = fleet.agents.map((agent) =>
                agent.egress.baseline.map(parseEgressDestination),
              );
            } catch (error) {
              throw new AdminCommandError(`The fleet file is not valid: ${String(error)}`);
            }
            const applied: Array<Record<string, unknown>> = [];
            for (const [index, agent] of fleet.agents.entries()) {
              const bot = await resolveBot(context, agent.bot, agent.spaceId);
              const placed = await placeBot(runtime, {
                botId: bot.id,
                hostName: agent.host,
                actor: `${OPERATOR}:apply`,
              });
              const computer = await placedComputerOf(context.prisma, bot.id);
              const destinations = baselines[index]!;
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
                // The new baseline is recorded first: a host that cannot be reached for the
                // revocations below still gets it from upkeep once it answers.
                if (destinations.length)
                  await allowComputerEgress(runtime, {
                    computerId: computer.id,
                    destinations,
                    ttlSeconds: MAX_EGRESS_TTL_SECONDS,
                    source: "baseline",
                    dns: agent.egress.dns,
                    actor: `${OPERATOR}:apply`,
                    reason: "fleet baseline",
                    replaces: current[0]?.id,
                  });
                // The first was swapped out above; any others close here.
                for (const grant of destinations.length ? current.slice(1) : current)
                  await revokeComputerEgress(runtime, {
                    computerId: computer.id,
                    grantId: grant.id,
                    actor: `${OPERATOR}:apply`,
                    reason: "baseline replaced",
                  });
              }
              applied.push({
                bot: shown(bot.name),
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
  clusterEgressAllowCommand,
  clusterEgressObserveCommand,
  clusterEgressProbeCommand,
  clusterEgressRevokeCommand,
  clusterEgressShowCommand,
  clusterEventsCommand,
  clusterHostAddCommand,
  clusterHostListCommand,
  clusterHostRemoveCommand,
  clusterPlaceCommand,
  clusterStatusCommand,
];
