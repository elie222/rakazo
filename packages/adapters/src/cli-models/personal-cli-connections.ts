import { accessSync, constants, existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { ModelCatalogEntry } from "@rakazo/contracts";
import { ConnectionSetupError } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  assertModelProviderAllowed,
  modelProviderAllowed,
  modelProviderAllowlist,
} from "../models/model-provider-allowlist.js";
import type { ModelProviderDefinition } from "../models/model-provider-registry.js";
import { modelProviderDefinition } from "../models/model-provider-registry.js";
import type { AcpAgentDescriptor } from "../runtime/acp/acp-agent.js";
import type { ProbedCliModels } from "../runtime/acp/acp-probe.js";
import { probeAcpAgent } from "../runtime/acp/acp-probe.js";
import { agentCli, connectableAgentClis } from "./agent-clis.js";
import { personalCliAccessCheck } from "./personal-access.js";

type PersonalCliConnectionInfo = {
  descriptor: AcpAgentDescriptor;
  connection: NonNullable<ModelProviderDefinition["cliConnection"]>;
};

export type PersonalCliHostCheck = (descriptor: AcpAgentDescriptor) => boolean;
export type PersonalCliProber = (
  descriptor: AcpAgentDescriptor,
  options?: { signal?: AbortSignal },
) => Promise<ProbedCliModels>;

/**
 * Returns the agent CLI descriptor and settings metadata when `provider` is offered as a personal
 * local CLI connection in Settings → Models.
 */
export function connectablePersonalCli(provider: string): PersonalCliConnectionInfo | undefined {
  const descriptor = agentCli(provider);
  const connection = modelProviderDefinition(provider)?.cliConnection;
  if (!descriptor || !connection) return undefined;
  return { descriptor, connection };
}

/** Whether `command` is executable on `PATH` (used to detect CLIs when inside a container). */
function commandOnPath(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const pathValue = env.PATH ?? env.Path ?? "";
  if (!pathValue) return false;
  const exts =
    process.platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
      : [""];
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      try {
        accessSync(join(dir, `${command}${ext}`), constants.X_OK);
        return true;
      } catch {
        // Keep checking PATH directories.
      }
    }
  }
  return false;
}

/**
 * Personal local CLI connections run on the user's own host OS (desktop native stack or source
 * checkout), never inside Docker containers that lack the host CLI binary and OS keychain.
 */
function isPersonalCliHostEligible(
  descriptor: AcpAgentDescriptor,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const inContainer =
    existsSync("/.dockerenv") || env.RAKAZO_LOOPBACK_HOST === "host.docker.internal";
  return !inContainer || commandOnPath(descriptor.command, env);
}

/**
 * Catalog entries for personal local CLI providers available on this install. Stays empty on
 * hosted Rakazo (model credit billing enabled), multi-user servers, and Docker containers without
 * the CLI.
 */
export async function personalCliCatalogEntries(deps: {
  prisma: PrismaClient;
  billingEnabled?: boolean;
  hostEligible?: PersonalCliHostCheck;
}): Promise<ModelCatalogEntry[]> {
  if (deps.billingEnabled) return [];
  if (typeof deps.prisma.user?.count !== "function") return [];
  const refusal = await personalCliAccessCheck(deps)();
  if (refusal) return [];
  const allowlist = modelProviderAllowlist();
  const hostEligible = deps.hostEligible ?? isPersonalCliHostEligible;
  const entries: ModelCatalogEntry[] = [];
  for (const descriptor of connectableAgentClis()) {
    const info = connectablePersonalCli(descriptor.id);
    if (!info) continue;
    if (!modelProviderAllowed(allowlist, descriptor.id)) continue;
    if (!hostEligible(descriptor)) continue;
    entries.push({
      provider: descriptor.id,
      providerName: info.connection.displayName,
      id: descriptor.id,
      label: info.connection.displayName,
      billing: info.connection.billing,
      auth: "cli",
      authHint: info.connection.hint,
      subscription: true,
      placeholder: true,
      images: descriptor.acceptsImages === true,
      cliSetup: {
        signInCommand: info.connection.signInCommand,
      },
    });
  }
  return entries;
}

/**
 * Verifies eligibility, host availability, and local CLI sign-in, then returns the models the CLI
 * offers for this personal account.
 */
export async function probePersonalCliModels(
  provider: string,
  deps: {
    prisma: PrismaClient;
    billingEnabled?: boolean;
    hostEligible?: PersonalCliHostCheck;
    probe?: PersonalCliProber;
  },
  signal?: AbortSignal,
): Promise<ProbedCliModels> {
  assertModelProviderAllowed(provider);
  const info = connectablePersonalCli(provider);
  if (!info) {
    throw new ConnectionSetupError("This provider does not support local CLI connections.");
  }
  const refusal = await personalCliAccessCheck(deps)();
  if (refusal) throw new ConnectionSetupError(refusal);
  const hostEligible = deps.hostEligible ?? isPersonalCliHostEligible;
  if (!hostEligible(info.descriptor)) {
    throw new ConnectionSetupError(
      `${info.descriptor.label} is only available on a personal local install running directly on this computer.`,
    );
  }
  const probe = deps.probe ?? probeAcpAgent;
  return probe(info.descriptor, { signal });
}
