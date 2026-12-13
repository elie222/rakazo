import { randomUUID } from "node:crypto";
import type { SecretStore } from "@rakazo/adapter-kit";
import { createAdapterContext } from "@rakazo/adapter-kit";
import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient, SandboxHost } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { DockerSandboxProvider } from "../../providers/computer/docker/docker-sandbox.js";
import { recordClusterEvent } from "./cluster-events.js";

/**
 * Sandbox hosts: machines running the Docker supervisor that bots' computers can be pinned to.
 * The control plane holds each host's supervisor token, encrypted; a host holds only its own.
 */

export type HostSecrets = Pick<SecretStore, "put" | "load">;

const HOST_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const HEALTH_TIMEOUT_MS = 5_000;

interface SandboxHostInput {
  name: string;
  supervisorUrl: string;
  token?: string;
  labels?: Record<string, string>;
}

interface SandboxHostView {
  name: string;
  supervisorUrl: string;
  labels: Record<string, string>;
  status: string;
  statusAt: Date | null;
  lastError: string | null;
  computers: number;
}

function systemContext(operation: string) {
  return createAdapterContext({ userId: "system", spaceId: "system" }, "", operation);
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

function labelsOf(value: Prisma.JsonValue): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

function sandboxHostView(host: SandboxHost & { _count?: { computers: number } }) {
  return {
    name: host.name,
    supervisorUrl: host.supervisorUrl,
    labels: labelsOf(host.labels),
    status: host.status,
    statusAt: host.statusAt,
    lastError: host.lastError,
    computers: host._count?.computers ?? 0,
  } satisfies SandboxHostView;
}

/** Adds a host, or changes one with the same name. A changed URL or token takes effect at once. */
export async function registerSandboxHost(
  deps: { prisma: PrismaClient; secrets: HostSecrets },
  input: SandboxHostInput,
  actor: string,
) {
  if (!HOST_NAME.test(input.name))
    throw new ClientError(
      "BAD_REQUEST",
      "A host name is lowercase letters, digits and dashes, at most 63 characters.",
    );
  const supervisorUrl = assertSupervisorUrl(input.supervisorUrl);
  return runAsSystem("an operator registers a sandbox host", async () => {
    const existing = await deps.prisma.sandboxHost.findUnique({ where: { name: input.name } });
    if (!existing && !input.token)
      throw new ClientError("BAD_REQUEST", "A new host needs its supervisor token.");
    const id = existing?.id ?? randomUUID();
    const tokenCipher = input.token
      ? (
          await deps.secrets.put(input.token, systemContext("sandbox-host.register"), {
            recordId: id,
          })
        ).ref
      : existing!.tokenCipher;
    const labels = (input.labels ?? labelsOf(existing?.labels ?? {})) as Prisma.InputJsonValue;
    const host = existing
      ? await deps.prisma.sandboxHost.update({
          where: { id },
          data: { supervisorUrl, tokenCipher, labels, status: "unknown", lastError: null },
        })
      : await deps.prisma.sandboxHost.create({
          data: { id, name: input.name, supervisorUrl, tokenCipher, labels },
        });
    await recordClusterEvent(deps.prisma, {
      action: existing ? "host.updated" : "host.registered",
      hostName: host.name,
      actor,
      detail: { supervisorUrl, labels, tokenChanged: Boolean(input.token) },
    });
    return host;
  });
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
    await prisma.sandboxHost.delete({ where: { id: host.id } });
    await recordClusterEvent(prisma, { action: "host.removed", hostName: name, actor });
    return host;
  });
  // An inline token went with its row; one kept in a remote store is deleted there too.
  if (deps.secrets.isRemote(removed.tokenCipher))
    await bestEffort(
      "delete a removed sandbox host's token",
      deps.secrets.delete(removed.tokenCipher, removed.id),
    );
}

/** One supervisor client per host, rebuilt when the host's URL or token changes. */
export class SandboxHostClients {
  private readonly clients = new Map<
    string,
    { version: string; provider: DockerSandboxProvider }
  >();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly secrets: HostSecrets,
  ) {}

  async forHost(host: SandboxHost) {
    const version = `${host.supervisorUrl}|${host.tokenCipher}`;
    const cached = this.clients.get(host.id);
    if (cached?.version === version) return cached.provider;
    const token = await this.secrets.load(host.tokenCipher, host.id);
    const provider = new DockerSandboxProvider(host.supervisorUrl, token, "cluster");
    this.clients.set(host.id, { version, provider });
    return provider;
  }

  async forHostId(hostId: string) {
    const host = await runAsSystem("load a sandbox host", () =>
      this.prisma.sandboxHost.findUniqueOrThrow({ where: { id: hostId } }),
    );
    return { host, provider: await this.forHost(host) };
  }

  /**
   * Whether the host's supervisor answers with this deployment's token and governs egress.
   * Resolves to an error message when it does not.
   */
  async check(host: SandboxHost): Promise<{ error?: string; bootId?: string }> {
    try {
      const health = await fetch(`${host.supervisorUrl}/health`, {
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
      const bootId = health.ok ? ((await health.json()) as { bootId?: string }).bootId : undefined;
      const token = await this.secrets.load(host.tokenCipher, host.id);
      const res = await fetch(`${host.supervisorUrl}/diagnostics/egress`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
      if (res.status === 401) return { error: "the supervisor refused this deployment's token" };
      if (!res.ok) return { error: `the supervisor answered ${res.status}` };
      const report = await res.text();
      if (!/Governed egress/.test(report))
        return {
          error: "the supervisor does not govern egress (SANDBOX_COMPUTER_EGRESS=governed)",
        };
      return { bootId };
    } catch (error) {
      return {
        error: `the supervisor is unreachable: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}
