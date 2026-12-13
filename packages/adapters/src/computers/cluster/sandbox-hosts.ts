import { randomUUID } from "node:crypto";
import type { SecretStore } from "@rakazo/adapter-kit";
import { ClientError } from "@rakazo/core";
import type { PrismaClient, SandboxHost } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { z } from "zod";
import { DockerSandboxProvider } from "../../providers/computer/docker/docker-sandbox.js";
import { clusterContext, recordClusterEvent } from "./cluster-events.js";
import { machinesLeftOn } from "./cluster-health.js";

/**
 * Sandbox hosts: machines running the Docker supervisor that bots' computers can be pinned to.
 * The control plane holds each host's supervisor token, encrypted; a host holds only its own.
 */

export type HostSecrets = Pick<SecretStore, "put" | "load">;

const HOST_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const HEALTH_TIMEOUT_MS = 5_000;
const SupervisorHealthSchema = z.object({
  egress: z.string().optional(),
});

interface SandboxHostInput {
  name: string;
  supervisorUrl: string;
  token?: string;
}

interface SandboxHostView {
  name: string;
  supervisorUrl: string;
  status: string;
  statusAt: Date | null;
  lastError: string | null;
  computers: number;
}

function assertSupervisorUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ClientError("BAD_REQUEST", "The supervisor URL is not a URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new ClientError("BAD_REQUEST", "The supervisor URL must use http or https.");
  if (url.username || url.password || url.search || url.hash)
    throw new ClientError("BAD_REQUEST", "The supervisor URL takes no credentials or query.");
  return url.toString().replace(/\/$/, "");
}

function sandboxHostView(host: SandboxHost & { _count?: { computers: number } }) {
  return {
    name: host.name,
    supervisorUrl: host.supervisorUrl,
    status: host.status,
    statusAt: host.statusAt,
    lastError: host.lastError,
    computers: host._count?.computers ?? 0,
  } satisfies SandboxHostView;
}

/** Adds a host, or changes one with the same name. A changed URL or token takes effect at once. */
export async function registerSandboxHost(
  deps: { prisma: PrismaClient; secrets: Pick<SecretStore, "put" | "delete" | "isRemote"> },
  input: SandboxHostInput,
  actor: string,
) {
  if (!HOST_NAME.test(input.name))
    throw new ClientError(
      "BAD_REQUEST",
      "A host name is lowercase letters, digits and dashes, at most 63 characters.",
    );
  const supervisorUrl = assertSupervisorUrl(input.supervisorUrl);
  const { host, retired } = await runAsSystem("an operator registers a sandbox host", async () => {
    const existing = await deps.prisma.sandboxHost.findUnique({ where: { name: input.name } });
    if (!existing && !input.token)
      throw new ClientError("BAD_REQUEST", "A new host needs its supervisor token.");
    const id = existing?.id ?? randomUUID();
    const tokenCipher = input.token
      ? (
          await deps.secrets.put(
            input.token,
            clusterContext({ userId: "system", spaceId: "system" }, "sandbox-host.register"),
            {
              recordId: id,
            },
          )
        ).ref
      : existing!.tokenCipher;
    const host = existing
      ? await deps.prisma.sandboxHost.update({
          where: { id },
          data: { supervisorUrl, tokenCipher, status: "unknown", lastError: null },
        })
      : await deps.prisma.sandboxHost.create({
          data: { id, name: input.name, supervisorUrl, tokenCipher },
        });
    await recordClusterEvent(deps.prisma, {
      action: existing ? "host.updated" : "host.registered",
      hostName: host.name,
      actor,
      facts: { supervisorUrl, tokenChanged: Boolean(input.token) },
    });
    const retired = existing?.tokenCipher !== tokenCipher ? existing?.tokenCipher : undefined;
    return { host, retired };
  });
  // A replaced token kept in a remote store is deleted there; an inline one went with the row.
  if (retired && deps.secrets.isRemote(retired))
    await bestEffort(
      "delete a sandbox host's replaced token",
      deps.secrets.delete(retired, host.id),
    );
  return host;
}

export async function listSandboxHosts(prisma: PrismaClient) {
  const hosts = await runAsSystem("list sandbox hosts", () =>
    prisma.sandboxHost.findMany({
      orderBy: { name: "asc" },
      include: { _count: { select: { computers: true } } },
    }),
  );
  return hosts.map(sandboxHostView);
}

export async function findSandboxHost(prisma: PrismaClient, name: string) {
  const host = await runAsSystem("find a sandbox host", () =>
    prisma.sandboxHost.findUnique({ where: { name } }),
  );
  if (!host) throw new ClientError("NOT_FOUND", `No sandbox host is named ${name}.`);
  return host;
}

/** Removes a host no computer is pinned to. */
export async function removeSandboxHost(
  deps: { prisma: PrismaClient; secrets: Pick<SecretStore, "delete" | "isRemote"> },
  name: string,
  actor: string,
  /** For a host that is gone for good: remove it anyway, and log the machines left on it. */
  options: { abandonLeftBehind?: boolean } = {},
) {
  const { prisma } = deps;
  const removed = await runAsSystem("an operator removes a sandbox host", async () => {
    const host = await findSandboxHost(prisma, name);
    const pinned = await prisma.computer.count({ where: { hostId: host.id } });
    if (pinned > 0)
      throw new ClientError(
        "CONFLICT",
        `${pinned} computer(s) are placed on ${name}; move or delete them first.`,
      );
    // Upkeep deletes those only while the host is registered: removing it would strand them.
    const left = await machinesLeftOn(prisma, host);
    if (left.length > 0 && !options.abandonLeftBehind)
      throw new ClientError(
        "CONFLICT",
        `${left.length} machine(s) a move left on ${name} are not deleted yet; bring the host back so upkeep can delete them, or pass --force if it is gone for good.`,
      );
    await prisma.sandboxHost.delete({ where: { id: host.id } });
    await recordClusterEvent(prisma, {
      action: "host.removed",
      hostName: name,
      actor,
      ...(left.length
        ? {
            facts: {
              abandoned: left.map(({ computerId, providerRef }) => ({ computerId, providerRef })),
            },
          }
        : {}),
    });
    return { ...host, abandoned: left.length };
  });
  // An inline token went with its row; one kept in a remote store is deleted there too.
  if (deps.secrets.isRemote(removed.tokenCipher))
    await bestEffort(
      "delete a removed sandbox host's token",
      deps.secrets.delete(removed.tokenCipher, removed.id),
    );
  return { abandoned: removed.abandoned };
}

/** One supervisor client per host, rebuilt when the host's URL or token changes. */
export class SandboxHostClients {
  private readonly clients = new Map<
    string,
    { version: string; provider: DockerSandboxProvider }
  >();

  constructor(private readonly secrets: HostSecrets) {}

  async forHost(host: SandboxHost) {
    const version = `${host.supervisorUrl}|${host.tokenCipher}`;
    const cached = this.clients.get(host.id);
    if (cached?.version === version) return cached.provider;
    const token = await this.secrets.load(host.tokenCipher, host.id);
    const provider = new DockerSandboxProvider(host.supervisorUrl, token, "cluster");
    this.clients.set(host.id, { version, provider });
    return provider;
  }

  /** Whether the host's supervisor takes this deployment's token and governs egress. */
  async check(host: SandboxHost): Promise<{ error?: string }> {
    try {
      const health = await fetch(`${host.supervisorUrl}/health`, {
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
      if (!health.ok) return { error: `the supervisor answered ${health.status}` };
      const { egress } = SupervisorHealthSchema.parse(await health.json());
      if (egress !== "governed")
        return {
          error: "the supervisor does not govern egress (SANDBOX_COMPUTER_EGRESS=governed)",
        };
      const token = await this.secrets.load(host.tokenCipher, host.id);
      const authed = await fetch(`${host.supervisorUrl}/diagnostics/egress`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
      if (authed.status === 401) return { error: "the supervisor refused this deployment's token" };
      if (authed.status === 503) return { error: (await authed.text()).slice(0, 300) };
      if (!authed.ok) return { error: `the supervisor answered ${authed.status}` };
      return {};
    } catch (error) {
      return {
        error: `the supervisor is unreachable: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}
