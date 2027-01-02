import { existsSync } from "node:fs";
import type { ModelCatalogEntry, ThinkingLevel } from "@rakazo/contracts";
import { ConnectionSetupError } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { resolveDeploymentModel } from "../models/deployment-model.js";
import {
  assertModelProviderAllowed,
  modelProviderAllowed,
  modelProviderAllowlist,
} from "../models/model-provider-allowlist.js";
import type { ModelProviderDefinition } from "../models/model-provider-registry.js";
import { modelProviderDefinition } from "../models/model-provider-registry.js";
import type { StoredModelSecret } from "../models/model-secret.js";
import {
  CLAUDE_CODE_PROVIDER_ID,
  claudeCodeCatalogEntries,
  probeClaudeCode,
} from "../providers/cli-model/claude-code/provider.js";
import type { AcpAgentDescriptor } from "../runtime/acp/acp-agent.js";
import type { ProbedCliModels } from "../runtime/acp/acp-probe.js";
import { probeAcpAgent, raceAbort } from "../runtime/acp/acp-probe.js";
import { agentCli, connectableAgentClis } from "./agent-clis.js";
import { personalCliAccessCheck } from "./personal-access.js";

type PersonalCliDescriptor = {
  id: string;
  label: string;
  acceptsImages?: boolean;
};

const claudeCodeCliDescriptor: PersonalCliDescriptor = {
  id: CLAUDE_CODE_PROVIDER_ID,
  label: "Claude Code",
  acceptsImages: true,
};

type PersonalCliConnectionInfo = {
  descriptor: PersonalCliDescriptor;
  connection: NonNullable<ModelProviderDefinition["cliConnection"]>;
  acp?: AcpAgentDescriptor;
};

export type PersonalCliHostCheck = () => boolean;
export type PersonalCliProber = (
  descriptor: PersonalCliDescriptor,
  options?: { signal?: AbortSignal },
) => Promise<ProbedCliModels>;

export { CLAUDE_CODE_PROVIDER_ID, claudeCodeCatalogEntries, personalCliAccessCheck };

/**
 * Whether `provider` runs the whole bot loop over ACP (and therefore can only be used as the main
 * model, not as a backup or approval model).
 */
export function isAcpPersonalCli(provider: string): boolean {
  return agentCli(provider) !== undefined;
}

/**
 * Returns the CLI descriptor and settings metadata when `provider` is offered as a personal local
 * CLI connection in Settings → Models.
 */
export function connectablePersonalCli(provider: string): PersonalCliConnectionInfo | undefined {
  const connection = modelProviderDefinition(provider)?.cliConnection;
  if (!connection) return undefined;
  const acp = agentCli(provider);
  if (acp) return { descriptor: acp, connection, acp };
  if (provider === CLAUDE_CODE_PROVIDER_ID) {
    return { descriptor: claudeCodeCliDescriptor, connection };
  }
  return undefined;
}

function connectablePersonalClis(): readonly PersonalCliDescriptor[] {
  const list: PersonalCliDescriptor[] = [...connectableAgentClis()];
  if (modelProviderDefinition(CLAUDE_CODE_PROVIDER_ID)?.cliConnection) {
    list.push(claudeCodeCliDescriptor);
  }
  return list;
}

/**
 * Personal local CLI connections run on the user's own host OS (desktop native stack or source
 * checkout), never inside Docker containers that lack the host CLI binary and OS keychain.
 */
export function isPersonalCliHostEligible(): boolean {
  return (
    !existsSync("/.dockerenv") &&
    !existsSync("/run/.containerenv") &&
    process.env.RAKAZO_LOOPBACK_HOST !== "host.docker.internal"
  );
}

export function personalCliHostRefusal(descriptor: Pick<PersonalCliDescriptor, "label">): string {
  return `${descriptor.label} is only available on a personal local install running directly on this computer.`;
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
  for (const descriptor of connectablePersonalClis()) {
    const info = connectablePersonalCli(descriptor.id);
    if (!info) continue;
    if (!modelProviderAllowed(allowlist, descriptor.id)) continue;
    if (!hostEligible()) continue;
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

type InFlightProbe = {
  promise: Promise<ProbedCliModels>;
  controller: AbortController;
  waiters: number;
};

const inFlightPersonalCliProbes = new Map<string, InFlightProbe>();

/** The operator's CLI is a connection even when there is no per-user credential row. */
export function deploymentCliModels(deployment?: { provider: string; model: string } | null) {
  if (deployment === undefined) {
    const configured = resolveDeploymentModel();
    if (!configured.hostCredentials) return [];
    deployment = configured;
  }
  return deployment?.provider === CLAUDE_CODE_PROVIDER_ID
    ? claudeCodeCatalogEntries(deployment.model)
    : [];
}

/**
 * Validates a model chosen on a deployment running with host-authenticated Claude Code CLI
 * credentials (no personal connection row needed), or returns `null` when that deployment mode
 * does not apply.
 */
export async function validateDeploymentClaudeCodeModel(
  deps: {
    prisma: PrismaClient;
    hostedProvider?: string;
    deployment?: { provider: string; model: string } | null;
  },
  input: {
    provider: string;
    model: string;
    credentialId?: string | null;
    thinkingLevel?: string | null;
  },
): Promise<
  | { ok: true; provider: string; model: string; thinkingLevel: string | null }
  | { ok: false; error: string }
  | null
> {
  if (input.credentialId || deps.hostedProvider || input.provider !== CLAUDE_CODE_PROVIDER_ID) {
    return null;
  }
  const models = deploymentCliModels(deps.deployment);
  if (!models.length) return null;
  const refusal = await personalCliAccessCheck({ prisma: deps.prisma, billingEnabled: false })();
  if (refusal) return { ok: false, error: refusal };
  const entry = models.find((item) => item.id === input.model);
  if (!entry) return { ok: false, error: "Choose a model offered by that provider" };
  if (
    input.thinkingLevel &&
    entry.thinkingLevels &&
    !entry.thinkingLevels.some((level) => level === input.thinkingLevel)
  ) {
    return { ok: false, error: "Unsupported thinking level" };
  }
  return {
    ok: true,
    provider: input.provider,
    model: input.model,
    thinkingLevel: input.thinkingLevel ?? null,
  };
}

/**
 * Thinking levels probed for `modelId` on a personal CLI connection: the model's own levels when
 * probed, `"off"` when the model was probed and offered none, and undefined when the model was
 * not probed (or the connection predates probing).
 */
export function cliThinkingLevels(
  secret: StoredModelSecret | undefined,
  modelId: string,
): ThinkingLevel[] | undefined {
  if (secret?.kind !== "cli" || !secret.modelThinkingLevels) return undefined;
  const key = modelId.trim();
  if (!Object.hasOwn(secret.modelThinkingLevels, key)) return undefined;
  const levels = secret.modelThinkingLevels[key] ?? [];
  return levels.length > 0 ? [...levels] : ["off"];
}

/** Allowed thinking levels for a model when no personal credential is stored. */
export function missingCredentialThinkingLevels(
  provider: string,
  modelId: string,
  credentialId: string | null | undefined,
  isPersonalCli: boolean,
): string[] | undefined {
  if (!credentialId && provider === CLAUDE_CODE_PROVIDER_ID) {
    const models = deploymentCliModels();
    if (models.length) return models.find((entry) => entry.id === modelId)?.thinkingLevels;
  }
  return isPersonalCli ? undefined : ["off"];
}

/** Returns a user-facing refusal message if a personal CLI provider is unavailable, else undefined. */
export async function personalCliAvailabilityError(
  provider: string,
  deps: { prisma: PrismaClient; billingEnabled?: boolean; hostEligible?: PersonalCliHostCheck },
): Promise<string | undefined> {
  try {
    await assertPersonalCliAvailable(provider, deps);
    return undefined;
  } catch (error) {
    if (error instanceof ConnectionSetupError) return error.message;
    throw error;
  }
}

/**
 * Verifies that `provider` is an eligible personal local CLI on this install (allowed by the
 * allowlist, single-user, non-billing, and running on an eligible host).
 */
export async function assertPersonalCliAvailable(
  provider: string,
  deps: {
    prisma: PrismaClient;
    billingEnabled?: boolean;
    hostEligible?: PersonalCliHostCheck;
  },
): Promise<PersonalCliConnectionInfo> {
  assertModelProviderAllowed(provider);
  const info = connectablePersonalCli(provider);
  if (!info) {
    throw new ConnectionSetupError("This provider does not support local CLI connections.");
  }
  const refusal = await personalCliAccessCheck(deps)();
  if (refusal) throw new ConnectionSetupError(refusal);
  const hostEligible = deps.hostEligible ?? isPersonalCliHostEligible;
  if (!hostEligible()) {
    throw new ConnectionSetupError(personalCliHostRefusal(info.descriptor));
  }
  return info;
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
  const info = await assertPersonalCliAvailable(provider, deps);
  if (deps.probe) {
    return deps.probe(info.descriptor, { signal });
  }
  if (signal?.aborted) {
    throw new ConnectionSetupError(`Cancelled checking ${info.descriptor.label}.`);
  }
  let entry = inFlightPersonalCliProbes.get(info.descriptor.id);
  if (!entry) {
    const controller = new AbortController();
    const runProbe = info.acp
      ? probeAcpAgent(info.acp, { signal: controller.signal })
      : probeClaudeCode({ signal: controller.signal });
    const promise = runProbe.finally(() => {
      if (inFlightPersonalCliProbes.get(info.descriptor.id)?.promise === promise) {
        inFlightPersonalCliProbes.delete(info.descriptor.id);
      }
    });
    entry = { promise, controller, waiters: 0 };
    inFlightPersonalCliProbes.set(info.descriptor.id, entry);
  }
  entry.waiters += 1;
  const active = entry;
  try {
    if (!signal) return await active.promise;
    return await raceAbort(
      active.promise,
      signal,
      () => new ConnectionSetupError(`Cancelled checking ${info.descriptor.label}.`),
    );
  } finally {
    active.waiters -= 1;
    if (active.waiters === 0) {
      if (inFlightPersonalCliProbes.get(info.descriptor.id) === active) {
        inFlightPersonalCliProbes.delete(info.descriptor.id);
      }
      active.controller.abort();
    }
  }
}
