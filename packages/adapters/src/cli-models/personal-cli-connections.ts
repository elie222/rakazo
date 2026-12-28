import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, rm } from "node:fs/promises";
import type { JobPublisher } from "@rakazo/adapter-kit";
import type { ModelCatalogEntry } from "@rakazo/contracts";
import { ConnectionSetupError } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { modelCreditBillingEnabled } from "../model-credits/billing-enabled.js";
import { resolveDeploymentModel } from "../models/deployment-model.js";
import {
  assertModelProviderAllowed,
  modelProviderAllowed,
  modelProviderAllowlist,
} from "../models/model-provider-allowlist.js";
import type { ModelProviderDefinition } from "../models/model-provider-registry.js";
import { modelProviderDefinition } from "../models/model-provider-registry.js";
import {
  CLAUDE_CODE_PROVIDER_ID,
  claudeCodeCatalogEntries,
  probeClaudeCode,
} from "../providers/cli-model/claude-code/provider.js";
import type { AcpAgentDescriptor } from "../runtime/acp/acp-agent.js";
import type { ProbedCliModels } from "../runtime/acp/acp-probe.js";
import { AcpSignInRequiredError, probeAcpAgent, raceAbort } from "../runtime/acp/acp-probe.js";

import { agentCli, connectableAgentClis, hasOwnerCliProfiles } from "./agent-clis.js";
import {
  checkOwnerSignInVolume,
  existingOwnerCliHome,
  ownerCliHome,
  ownerCliProfileRoot,
  ownerProfileDirectory,
  removeOwnerCliAccounts,
  removeProfileDirectory,
} from "./owner-cli-profile.js";
import { PERSONAL_CLI_BILLING_REFUSAL, personalCliAccessCheck } from "./personal-access.js";

export { inboundModelRefusal } from "./agent-clis.js";
export { hasOwnerCliProfiles, ownerCliProfileRoot, removeOwnerCliAccounts };

type PersonalCliDescriptor = Pick<
  AcpAgentDescriptor,
  "id" | "label" | "acceptsImages" | "signInOwner" | "forOwnerHome"
>;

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

/** Remove only the retired generation. Reconnecting creates a new profile id. */
export async function removeOwnerCliProfile(provider: string, ownerId: string, profileId: string) {
  const root = ownerCliProfileRoot();
  if (!root)
    throw new ConnectionSetupError("Mount the personal CLI volume to retire this profile.");
  await removeProfileDirectory(root, (volume) =>
    ownerProfileDirectory(volume, provider, ownerId, profileId),
  );
}

export function ownerCliCleanupJob(provider: string, userId: string, profileId: string) {
  return {
    name: "cli.profile.cleanup" as const,
    payload: { provider, userId, profileId },
    replaceKey: "cli.profile.cleanup:" + profileId,
    availableAt: new Date(Date.now() + 60_000),
  };
}

export function ownerCliAccountCleanupJob(userId: string) {
  return {
    name: "cli.profile.cleanup" as const,
    payload: { deletedUserId: userId },
    replaceKey: `cli.owner.cleanup:${userId}`,
    availableAt: new Date(Date.now() + 60_000),
  };
}

export async function finishOwnerCliCleanup(
  jobs: JobPublisher,
  job: ReturnType<typeof ownerCliCleanupJob | typeof ownerCliAccountCleanupJob>,
) {
  const { payload } = job;
  try {
    if ("deletedUserId" in payload) await removeOwnerCliAccounts(payload.deletedUserId);
    else await removeOwnerCliProfile(payload.provider, payload.userId, payload.profileId);
    await jobs.cancel(job.replaceKey);
  } catch {
    // Keep the durable backup if either the volume or the queue is unavailable.
    await jobs.enqueue({ ...job, availableAt: new Date() });
  }
}

export async function probeOwnerCliModels(
  provider: string,
  ownerId: string,
  profileId: string,
  deps: { prisma: PrismaClient; billingEnabled?: boolean; probe?: typeof probeAcpAgent },
  signal?: AbortSignal,
) {
  const root = ownerCliProfileRoot();
  assertModelProviderAllowed(provider);
  const descriptor = connectablePersonalCli(provider)?.descriptor;
  if (
    !root ||
    !hasOwnerCliProfiles(provider) ||
    !descriptor?.forOwnerHome ||
    (await modelCreditBillingEnabled(deps))
  ) {
    throw new ConnectionSetupError("Personal CLI refresh is unavailable.");
  }
  // Only reopen the profile bound to this connection. A retired profile stays retired.
  const reconnect = () =>
    new ClientError("BAD_REQUEST", "Sign in again to refresh the models on your CLI account.");
  await using profile = await existingOwnerCliHome(root, provider, ownerId, profileId);
  if (!profile) throw reconnect();
  try {
    return await (deps.probe ?? probeAcpAgent)(descriptor.forOwnerHome(profile.home), { signal });
  } catch (error) {
    if (error instanceof AcpSignInRequiredError) throw reconnect();
    throw error;
  }
}

export async function signInOwnerCli(
  provider: string,
  ownerId: string,
  deps: { prisma: PrismaClient; billingEnabled?: boolean; jobs: JobPublisher },
  authorize: (url: string) => Promise<string>,
  signal: AbortSignal,
) {
  assertModelProviderAllowed(provider);
  const info = connectablePersonalCli(provider);
  const root = ownerCliProfileRoot();
  if (
    !root ||
    !info?.descriptor.signInOwner ||
    !info.descriptor.forOwnerHome ||
    (await modelCreditBillingEnabled(deps))
  ) {
    throw new ConnectionSetupError("Personal CLI sign-in is unavailable.");
  }
  await checkOwnerSignInVolume(root);
  const profileId = randomUUID();
  const cleanup = ownerCliCleanupJob(provider, ownerId, profileId);
  // Longer than the login session. Saving the credential cancels this in the same transaction.
  await deps.jobs.enqueue({ ...cleanup, availableAt: new Date(Date.now() + 24 * 60 * 60_000) });
  const discard = () =>
    bestEffort("remove unused personal CLI profile", finishOwnerCliCleanup(deps.jobs, cleanup));
  try {
    await using profile = await ownerCliHome(root, provider, ownerId, profileId);
    try {
      await info.descriptor.signInOwner(profile.home, authorize, signal);
      const catalog = await probeAcpAgent(info.descriptor.forOwnerHome(profile.home), { signal });
      signal.throwIfAborted();
      requireCliModels(catalog);
      // Authorization can outlive a mount swap. The probe used the original descriptor,
      // but the next turn will open the configured volume again.
      const signedIn = await lstat(profile.home, { bigint: true });
      const verifyProfile = async () => {
        await using current = await existingOwnerCliHome(root, provider, ownerId, profileId);
        const info = current && (await lstat(current.home, { bigint: true }));
        if (!info || info.dev !== signedIn.dev || info.ino !== signedIn.ino)
          throw new ConnectionSetupError("The personal CLI volume changed. Sign in again.");
      };
      await verifyProfile();
      signal.throwIfAborted();
      const cancel = () => {
        void discard();
      };
      signal.addEventListener("abort", cancel, { once: true });
      return {
        profileId,
        ...catalog,
        discard,
        verifyProfile,
        claim: () => signal.removeEventListener("abort", cancel),
      };
    } catch (error) {
      // Only this descriptor can still reach the abandoned login after a swap.
      await bestEffort(
        "remove abandoned CLI login",
        rm(profile.home, { recursive: true, force: true }),
      );
      throw error;
    }
  } catch (error) {
    await discard();
    throw error;
  }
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
  if (refusal && !ownerCliProfileRoot()) return [];
  const allowlist = modelProviderAllowlist();
  const hostEligible = deps.hostEligible ?? isPersonalCliHostEligible;
  const entries: ModelCatalogEntry[] = [];
  for (const descriptor of connectablePersonalClis()) {
    const info = connectablePersonalCli(descriptor.id);
    if (!info) continue;
    if (!modelProviderAllowed(allowlist, descriptor.id)) continue;
    const personal = hasOwnerCliProfiles(descriptor.id);
    if (personal) {
      const root = ownerCliProfileRoot();
      if (!root || (await modelCreditBillingEnabled(deps))) continue;
      try {
        await checkOwnerSignInVolume(root);
      } catch {
        // Do not fall back to the machine's own login for a broken owner volume.
        continue;
      }
    }
    if (!personal && (refusal || !hostEligible())) continue;
    entries.push({
      provider: descriptor.id,
      providerName: info.connection.displayName,
      id: descriptor.id,
      label: info.connection.displayName,
      billing: info.connection.billing,
      auth: personal ? "oauth" : "cli",
      cliRuntime: true,
      authHint: info.connection.hint,
      subscription: true,
      placeholder: true,
      images: descriptor.acceptsImages === true,
      ...(personal
        ? { signIn: "auth-url" as const, oauthLabel: info.connection.displayName }
        : { cliSetup: { signInCommand: info.connection.signInCommand } }),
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

/**
 * Validates a model chosen on a deployment running with host-authenticated Claude Code CLI
 * credentials (no personal connection row needed), or returns `null` when that deployment mode
 * does not apply.
 */
export async function validateDeploymentClaudeCodeModel(
  deps: { prisma: PrismaClient; hostedProvider?: string },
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
  const deployment = resolveDeploymentModel();
  if (
    !deployment.configured ||
    !deployment.hostCredentials ||
    deployment.provider !== CLAUDE_CODE_PROVIDER_ID
  ) {
    return null;
  }
  const refusal = await personalCliAccessCheck({ prisma: deps.prisma, billingEnabled: false })();
  if (refusal) return { ok: false, error: refusal };
  const entry = claudeCodeCatalogEntries(deployment.model).find((item) => item.id === input.model);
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

/** Allowed thinking levels for a model when no personal credential is stored. */
export function missingCredentialThinkingLevels(
  provider: string,
  modelId: string,
  credentialId: string | null | undefined,
  isPersonalCli: boolean,
): string[] | undefined {
  if (!credentialId && provider === CLAUDE_CODE_PROVIDER_ID) {
    const deployment = resolveDeploymentModel();
    if (
      deployment.configured &&
      deployment.hostCredentials &&
      deployment.provider === CLAUDE_CODE_PROVIDER_ID
    ) {
      return claudeCodeCatalogEntries(deployment.model).find((item) => item.id === modelId)
        ?.thinkingLevels;
    }
  }
  return isPersonalCli ? undefined : ["off"];
}

/** Returns a user-facing refusal message if a personal CLI provider is unavailable, else undefined. */
export async function personalCliAvailabilityError(
  provider: string,
  deps: Parameters<typeof assertPersonalCliAvailable>[1],
  use: "host" | "selection" = "host",
): Promise<string | undefined> {
  try {
    await assertPersonalCliAvailable(provider, deps, use);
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
    prisma: Pick<PrismaClient, "deploymentSettings" | "user">;
    billingEnabled?: boolean;
    hostEligible?: PersonalCliHostCheck;
  },
  use: "host" | "selection" = "host",
): Promise<PersonalCliConnectionInfo> {
  assertModelProviderAllowed(provider);
  const info = connectablePersonalCli(provider);
  if (!info) {
    throw new ConnectionSetupError("This provider does not support local CLI connections.");
  }
  if (use === "selection" && hasOwnerCliProfiles(provider)) {
    if (await modelCreditBillingEnabled(deps))
      throw new ConnectionSetupError(PERSONAL_CLI_BILLING_REFUSAL);
    return info;
  }
  const refusal = await personalCliAccessCheck(deps)();
  if (refusal) throw new ConnectionSetupError(refusal);
  const hostEligible = deps.hostEligible ?? isPersonalCliHostEligible;
  if (!hostEligible()) {
    throw new ConnectionSetupError(personalCliHostRefusal(info.descriptor));
  }
  return info;
}

// A refresh can withdraw all models. A new connection needs at least one.
function requireCliModels(catalog: ProbedCliModels) {
  if (!catalog.models.length)
    throw new ClientError("BAD_REQUEST", "This CLI account returned no models.");
  return catalog;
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
    return requireCliModels(await deps.probe(info.descriptor, { signal }));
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
    const catalog = signal
      ? await raceAbort(
          active.promise,
          signal,
          () => new ConnectionSetupError(`Cancelled checking ${info.descriptor.label}.`),
        )
      : await active.promise;
    return requireCliModels(catalog);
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
