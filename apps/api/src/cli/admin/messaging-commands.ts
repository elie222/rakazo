import type { AdapterContext, JobPublisher } from "@rakazo/adapter-kit";
import {
  DeploymentMessagingSettings,
  GraphileJobPublisher,
  registeredDeploymentMessagingCodecs,
} from "@rakazo/adapters";
import { isMessagingEmail } from "@rakazo/core";
import { recordSecurityEvent } from "@rakazo/db";
import { adminAccountTarget, findAdminAccountByTarget } from "./account-target.js";
import type { AdminCommand, AdminContext, AdminResult } from "./admin-command.js";
import { AdminCommandError } from "./admin-command.js";

const MAX_STDIN_BYTES = 64 * 1024;

export const messagingAccessCommand: AdminCommand = {
  path: ["messaging", "access"],
  usage: "<grant|revoke> <email|userId>",
  flags: [],
  parse: ([action, rawTarget, ...extra]) => {
    const target = adminAccountTarget(rawTarget);
    if (!target || extra.length || (action !== "grant" && action !== "revoke")) return null;
    return async ({ prisma, env }) => {
      const user = await findAdminAccountByTarget(prisma, target);
      const grant = action === "grant";
      if (grant && isMessagingEmail(user.email))
        throw new AdminCommandError("Choose an account with a verified email");
      const result = await prisma.user.updateMany({
        where: { id: user.id, ...(grant && { email: user.email, emailVerified: true }) },
        data: { canManageMessaging: grant },
      });
      if (!result.count) throw new AdminCommandError("Account unavailable or email unverified");
      await recordSecurityEvent({
        type: "deployment.settings.changed",
        userId: user.id,
        metadata: { by: "operator", changed: "canManageMessaging", action },
      });
      const admin = env.adminEmails.includes(user.email.toLowerCase());
      return {
        text: grant
          ? "Messaging access granted. Reload Settings → Messaging."
          : admin
            ? "Messaging grant removed. Server admins retain access."
            : "Messaging access revoked.",
        json: { userId: user.id, granted: grant, admin },
      };
    };
  },
};

export const messagingStatusCommand: AdminCommand = {
  path: ["messaging", "status"],
  usage: "[provider]",
  flags: [],
  parse: (args) => (args.length <= 1 ? (context) => messagingStatus(context, args[0]) : null),
};

export const messagingSetCommand: AdminCommand = {
  path: ["messaging", "set"],
  usage: "<provider>  # reads JSON config from stdin",
  flags: [],
  parse: ([provider, ...extra]) =>
    provider && !extra.length ? (context) => messagingSet(context, provider) : null,
};

export const messagingPauseCommand: AdminCommand = {
  path: ["messaging", "pause"],
  usage: "<provider>",
  flags: [],
  parse: ([provider, ...extra]) =>
    provider && !extra.length ? (context) => messagingToggle(context, provider, false) : null,
};

export const messagingEnableCommand: AdminCommand = {
  path: ["messaging", "enable"],
  usage: "<provider>",
  flags: [],
  parse: ([provider, ...extra]) =>
    provider && !extra.length ? (context) => messagingToggle(context, provider, true) : null,
};

export const messagingRemoveCommand: AdminCommand = {
  path: ["messaging", "remove"],
  usage: "<provider>",
  flags: [],
  parse: ([provider, ...extra]) =>
    provider && !extra.length ? (context) => messagingRemove(context, provider) : null,
};

function settingsFor(context: AdminContext): DeploymentMessagingSettings {
  return new DeploymentMessagingSettings(
    context.prisma,
    context.secrets,
    registeredDeploymentMessagingCodecs(),
  );
}

function jobsFor(context: AdminContext): { jobs: JobPublisher; close: () => Promise<void> } {
  const jobs = new GraphileJobPublisher(context.pool, context.prisma);
  context.useJobs?.(jobs);
  return { jobs, close: () => jobs.close() };
}

function adminAdapterContext(operationId: string, signal: AbortSignal): AdapterContext {
  return {
    operationId,
    traceId: operationId,
    spaceId: "",
    userId: "operator",
    signal,
  };
}

async function readStdinJson(): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buffer.byteLength;
    if (total > MAX_STDIN_BYTES) {
      throw new AdminCommandError("Configuration JSON exceeds 64 KiB limit");
    }
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) throw new AdminCommandError("Provide JSON configuration on stdin");
  try {
    return JSON.parse(raw);
  } catch {
    throw new AdminCommandError("Stdin must be valid JSON");
  }
}

export async function messagingStatus(
  context: AdminContext,
  provider?: string,
  settings = settingsFor(context),
): Promise<AdminResult> {
  if (provider) {
    if (!settings.has(provider)) {
      throw new AdminCommandError(`Unknown deployment messaging provider: ${provider}`);
    }
    const loaded = await settings.load(provider);
    const summary =
      loaded.state === "absent" ? { provider, configured: false, enabled: false } : loaded.summary;
    return {
      text: formatSummary(summary),
      json: { connection: summary },
    };
  }
  const summaries = await settings.listSummaries();
  return {
    text: summaries.length
      ? summaries.map(formatSummary).join("\n")
      : "No deployment messaging providers registered.",
    json: { connections: summaries },
  };
}

export async function messagingSet(
  context: AdminContext,
  provider: string,
  options: {
    input?: unknown;
    settings?: DeploymentMessagingSettings;
    jobs?: JobPublisher;
  } = {},
): Promise<AdminResult> {
  const settings = options.settings ?? settingsFor(context);
  const submitted = options.input !== undefined ? options.input : await readStdinJson();
  let payload = submitted;
  if (typeof submitted === "object" && submitted !== null && !Array.isArray(submitted)) {
    const submittedRecord = submitted as Record<string, unknown>;
    let defaultEnabled = true;
    if (!("enabled" in submittedRecord)) {
      const existing = await settings.load(provider);
      if (existing.state === "paused") defaultEnabled = false;
    }
    payload = { enabled: defaultEnabled, ...submittedRecord, provider };
  }
  const ownedJobs = options.jobs ? undefined : jobsFor(context);
  try {
    const summary = await settings.save(
      provider,
      payload,
      adminAdapterContext(`admin.messaging.set:${provider}`, context.signal),
      options.jobs ?? ownedJobs!.jobs,
    );
    return {
      text: `Saved ${formatSummary(summary)}`,
      json: { connection: summary },
    };
  } finally {
    await ownedJobs?.close();
  }
}

export async function messagingToggle(
  context: AdminContext,
  provider: string,
  enabled: boolean,
  options: {
    settings?: DeploymentMessagingSettings;
    jobs?: JobPublisher;
  } = {},
): Promise<AdminResult> {
  const settings = options.settings ?? settingsFor(context);
  const ownedJobs = options.jobs ? undefined : jobsFor(context);
  try {
    const result = await settings.setEnabled(
      provider,
      enabled,
      adminAdapterContext(
        `admin.messaging.${enabled ? "enable" : "pause"}:${provider}`,
        context.signal,
      ),
      options.jobs ?? ownedJobs!.jobs,
    );
    const note = enabled
      ? "API webhooks and worker outbound sends are active on this line."
      : "API webhooks now refuse traffic and worker pending sends stay held until re-enabled.";
    return {
      text: `${result.changed ? (enabled ? "Enabled" : "Paused") : "Already"} ${formatSummary(result.summary)}\n${note}`,
      json: { changed: result.changed, connection: result.summary },
    };
  } finally {
    await ownedJobs?.close();
  }
}

export async function messagingRemove(
  context: AdminContext,
  provider: string,
  options: {
    settings?: DeploymentMessagingSettings;
    jobs?: JobPublisher;
  } = {},
): Promise<AdminResult> {
  const settings = options.settings ?? settingsFor(context);
  const ownedJobs = options.jobs ? undefined : jobsFor(context);
  try {
    const removed = await settings.remove(provider, options.jobs ?? ownedJobs!.jobs);
    return {
      text: removed
        ? `Removed deployment messaging configuration for ${provider}.`
        : `No deployment messaging configuration saved for ${provider}.`,
      json: { provider, removed },
    };
  } finally {
    await ownedJobs?.close();
  }
}

function formatSummary(summary: {
  provider: string;
  configured: boolean;
  enabled: boolean;
  address?: string | undefined;
}): string {
  const state = !summary.configured ? "not configured" : summary.enabled ? "enabled" : "paused";
  const line = summary.address ? ` (${summary.address})` : "";
  return `${summary.provider}: ${state}${line}`;
}
