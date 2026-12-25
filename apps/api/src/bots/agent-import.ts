import { ORPCError } from "@orpc/server";
import type { SecretStore } from "@rakazo/adapter-kit";
import type { AgentImportSettings, ImportedMcpServer } from "@rakazo/adapters";
import {
  BUILTIN_AGENT_SKILLS,
  isCatalogModelChoice,
  readAgentImportSettings,
  readBotExportImportSettings,
} from "@rakazo/adapters";
import type {
  Actor,
  AgentImportErrorReason,
  AgentImportFile,
  AgentImportLeftover,
  AgentImportManyInput,
  AgentImportMemoryDestination,
  AgentImportNeed,
  AgentImportPlan,
  AgentImportSetupItem,
  AgentImportWarning,
  Bot,
  BotAvatarSet,
  ConnectionCatalogItem,
  CreateRoutineInput as CreateRoutineInputType,
  Group,
  McpServerConfigInput,
  MessageBlock,
} from "@rakazo/contracts";
import {
  AgentImportCreateInput,
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_INSTRUCTIONS_MAX_LENGTH,
  CreateRoutineInput,
  isValidTimeZone,
  MEMORY_INDEX_PATH,
} from "@rakazo/contracts";
import type { RoutineTriggersAvailable, SkillFiles } from "@rakazo/core";
import {
  agentImportLeftoverMessages,
  agentImportSelection,
  agentImportUncheckedByDefault,
  appConnectCard,
  ClientError,
  importedInstructions,
  isAbortError,
  isCredentialWorkspacePath,
  isRecord,
  isSafeWorkspaceImportPath,
  isTimeoutError,
  looksLikeCredential,
  messagingProviderName,
  parseAgentImport,
  readAgentImportFolder,
  renameRoutineSkillMentions,
  renameRoutineSkills,
  resolveAgentImportNames,
} from "@rakazo/core";
import type { McpServer as McpServerRow, Prisma, PrismaClient, Routine } from "@rakazo/db";
import {
  allowConnectedTool,
  appendEventInTransaction,
  assertToolAllowed,
  availableInSpace,
  BotCreationLockedError,
  createThreadMessageInTransaction,
  isUniqueViolation,
  mayCreateBots,
  mcpServerToolKeys,
  organizationPolicyForSpace,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import {
  importedServerNeedsOAuth,
  isManagedPresetCandidate,
  partitionManagedImportApps,
} from "./agent-import-apps.js";
import { requestDigest } from "./agent-import-digest.js";
import type { ImportRecord } from "./agent-import-setup.js";
import { importedSkillNames, RENAMED_INSTRUCTIONS_TOO_LONG } from "./agent-import-skill-names.js";

export { agentImportSetupState } from "./agent-import-setup.js";

type Reader = Pick<Prisma.TransactionClient, "memoryDocument" | "agentSkill" | "mcpServer">;
type Stored = Awaited<ReturnType<SecretStore["put"]>> | null;

/**
 * The router's own write paths, so imported settings are validated, encrypted and scheduled
 * exactly as when added by hand.
 */
export type AgentImportServices<PreparedKey = unknown> = {
  prisma: PrismaClient;
  createBot: (
    actor: Actor,
    input: {
      name: string;
      description: string;
      instructions: string;
      notifyOnFinish: boolean;
      color?: string;
      avatarSet?: BotAvatarSet;
      computerMode: AgentImportCreateInput["computerMode"];
      modelProvider: string | null;
      modelId: string | null;
      seed: (tx: Prisma.TransactionClient, botId: string) => Promise<void>;
    },
  ) => Promise<Bot>;
  hasModelConnection: (actor: Actor, provider: string) => Promise<boolean>;
  /** Decrypted only to tell set from blank; never returned to a client. */
  mcpCredentialValues: (
    actor: Actor,
    server: { id: string; secretId: string },
  ) => Promise<{ headers: Record<string, string>; env: Record<string, string> } | null>;
  connectedProviders: (actor: Actor, providers: string[]) => Promise<Set<string>>;
  /** `bots.update`'s model check; an error message or null. */
  validateBotModel: (actor: Actor, provider: string, modelId: string) => Promise<string | null>;
  /** Which stdio commands this actor may import; only admins add stdio servers. */
  stdioAllowed: (actor: Actor) => Promise<(command: string) => boolean>;
  /** `models.connect`'s checks and encryption for a key, without writing it. */
  prepareModelKey: (
    actor: Actor,
    input: { provider: string; apiKey: string; modelId?: string },
    signal?: AbortSignal,
  ) => Promise<PreparedKey>;
  /** Create-only: null, and nothing written, when the provider is already connected. */
  writeModelKey: (
    tx: Prisma.TransactionClient,
    actor: Actor,
    prepared: PreparedKey,
  ) => Promise<{ id: string; secretId: string; provider: string } | null>;
  afterModelKey: (provider: string) => void;
  prepareMcpServer: (actor: Actor, input: McpServerConfigInput) => Promise<Stored>;
  insertMcpServer: (
    tx: Prisma.TransactionClient,
    actor: Actor,
    input: McpServerConfigInput,
    stored: Stored,
  ) => Promise<McpServerRow>;
  findBot: (actor: Actor, botId: string) => Promise<Bot | null>;
  /** The event triggers the routine editor offers on this server. */
  routineTriggers: RoutineTriggersAvailable;
  assertRoutineSchedule: (input: CreateRoutineInputType) => void;
  routineNextRunAt: (input: CreateRoutineInputType) => Date | null;
  routineRowData: (
    actor: Actor,
    input: CreateRoutineInputType,
    nextRunAt: Date | null,
  ) => Prisma.RoutineUncheckedCreateInput;
  announceRoutine: (
    actor: Actor,
    bot: { id: string; thread: { id: string } | null },
    row: Routine,
  ) => Promise<void>;
  notifyThread: (threadId: string, seq: number) => Promise<void>;
  /** Writes explicitly selected workspace files strictly into the new bot's own workspace. */
  writeWorkspaceFiles?: (
    actor: Actor,
    botId: string,
    files: readonly { path: string; content: string }[],
  ) => Promise<void>;
  /** Creates a group in the actor's space using the existing group creation path. */
  createGroup?: (actor: Actor, input: { name: string; botIds: string[] }) => Promise<Group>;
  /** Lists active groups in the actor's space so retried restores avoid duplicating groups. */
  listGroups?: (actor: Actor) => Promise<Group[]>;
  /** Managed connector catalog, so known MCP endpoints route through it instead. */
  managedAppCatalog?: (actor: Actor) => Promise<ConnectionCatalogItem[]>;
};

const BLOCKING: ReadonlySet<AgentImportWarning> = new Set(["unsupported_command"]);

function parsePlan(
  files: AgentImportFile[],
  skillFiles: SkillFiles,
  routineTriggers: RoutineTriggersAvailable,
): AgentImportPlan {
  const plan = parseAgentImport(files, skillFiles, routineTriggers);
  if ("error" in plan) throw new ORPCError("BAD_REQUEST", { message: plan.error });
  return plan;
}

async function takenNames(db: Reader, actor: Actor) {
  const owner = { spaceId: actor.spaceId, userId: actor.userId };
  const documents = await db.memoryDocument.findMany({
    where: { ...owner, scope: "user", botId: null },
    select: { path: true },
  });
  // Names already taken here include the owner's items from other spaces that reach this one.
  const skills = await db.agentSkill.findMany({
    where: availableInSpace(actor),
    select: { name: true },
  });
  const servers = await db.mcpServer.findMany({
    where: availableInSpace(actor),
    select: { slug: true },
  });
  return {
    spaceMemoryPaths: documents.map((document) => document.path),
    skillNames: [...skills, ...BUILTIN_AGENT_SKILLS].map((skill) => skill.name),
    mcpSlugs: servers.map((server) => server.slug),
  };
}

export type Built = {
  plan: AgentImportPlan;
  settings: (AgentImportSettings & { keyValues: Map<string, string> }) | null;
  /** Leftovers as read, before the preview's skill names; absent when a plan has none. */
  leftoverInputs?: Map<string, AgentImportLeftover>;
  routineInputs: Map<string, CreateRoutineInputType>;
  mcpConfigs: Map<string, ImportedMcpServer & { slug: string }>;
  connectedKeyIds: Set<string>;
  /** Skills left out of the plan because the user has the same one, by the name theirs has. */
  reusedSkills?: ReadonlyMap<string, string>;
  /** Whether the organization policy permits personal MCP servers in this space. */
  allowPersonalMcp?: boolean;
};

/** Key values stay in `settings.keyValues` and never enter the plan. */
async function buildPlan(
  services: AgentImportServices,
  actor: Actor,
  input: { files: AgentImportFile[]; includeSecrets: boolean; skillFiles: SkillFiles },
): Promise<Built> {
  const { files, includeSecrets } = input;
  const base = parsePlan(files, input.skillFiles, services.routineTriggers);
  const taken = await takenNames(services.prisma, actor);
  const plan = resolveAgentImportNames(base, taken);
  const routineInputs = new Map<string, CreateRoutineInputType>();
  const mcpConfigs = new Map<string, ImportedMcpServer & { slug: string }>();
  const connectedKeyIds = new Set<string>();
  let settings: Built["settings"];
  if (base.source === "grok_bot" || base.source === "rakazo") {
    // parsePlan has checked that this file holds exactly one bot's export.
    settings = readBotExportImportSettings(files[0]!, services.routineTriggers);
  } else {
    const folder =
      base.source === "document" ? null : readAgentImportFolder(files, { includeSecrets });
    settings = folder
      ? readAgentImportSettings(folder, {
          includeSecrets,
          stdioAllowed: await services.stdioAllowed(actor),
        })
      : null;
  }
  if (!settings) return { plan, settings: null, routineInputs, mcpConfigs, connectedKeyIds };

  let model: AgentImportPlan["model"] = null;
  if (settings.model) {
    const { title, provider, providerName, modelId, known } = settings.model;
    const usable = (await services.validateBotModel(actor, provider, modelId)) === null;
    const status = usable ? "ready" : known ? "needs_key" : "unknown";
    model = { id: "model", title, provider, providerName, modelId, status };
  }

  const found = [...plan.skipped, ...settings.skipped];
  // An app to connect again is something the new bot can help with, so it goes to its chat.
  const skipped = found.filter((entry) => entry.reason !== "reconnect");
  const appLeftovers = found
    .filter((entry) => entry.reason === "reconnect")
    .map((entry, index) => ({
      id: `leftover:app:${index}`,
      title: entry.path
        .replace(/^apps: /, "")
        .replace(/\s+/g, " ")
        .slice(0, 80),
      content: "A connected app. Connect it again.",
    }));
  const apiKeys: AgentImportPlan["apiKeys"] = [];
  for (const key of settings.apiKeys) {
    if (await services.hasModelConnection(actor, key.provider)) {
      skipped.push({ path: key.source, reason: "connected" });
      connectedKeyIds.add(key.id);
    } else {
      apiKeys.push({ id: key.id, title: key.title, provider: key.provider });
    }
  }

  const slugs = new Set(taken.mcpSlugs);
  const allowServers =
    !settings.mcpServers.length ||
    (await organizationPolicyForSpace(services.prisma, actor.spaceId)).allowPersonalMcp;
  const mcpServers: AgentImportPlan["mcpServers"] = [];
  for (const server of settings.mcpServers) {
    if (!allowServers && !(services.managedAppCatalog && isManagedPresetCandidate(server.config))) {
      skipped.push({ path: server.title, reason: "unsupported", blockedByOrganization: true });
      continue;
    }
    const slug = freeSlug(server.config.slug, slugs);
    mcpConfigs.set(server.id, { ...server, slug });
    mcpServers.push({
      id: server.id,
      title: server.title,
      name: slug,
      content: server.content,
      warnings: server.warnings,
      status: server.status,
    });
  }

  const originalSkillNames = new Map(base.skills.map((skill) => [skill.id, skill.name]));
  const previewSkillNames = new Map<string, string>([
    ...taken.skillNames.map((name): [string, string] => [name, name]),
    ...plan.skills.flatMap((skill): [string, string][] => {
      const original = originalSkillNames.get(skill.id);
      return original ? [[original, skill.name]] : [];
    }),
  ]);
  const fallbackZone = await savedTimeZone(services.prisma, actor);
  const routines: AgentImportPlan["routines"] = [];
  for (const routine of settings.routines) {
    const timezone = routine.timezone ?? fallbackZone;
    let modelFields: Partial<Pick<CreateRoutineInputType, "modelProvider" | "modelId">> = {};
    let routineModel: AgentImportPlan["routines"][number]["model"];
    let warnings = routine.warnings;

    if (routine.model) {
      const { provider, modelId, title, known } = routine.model;
      const usable = (await services.validateBotModel(actor, provider, modelId)) === null;
      if (usable) {
        modelFields = { modelProvider: provider, modelId };
      } else {
        // The key may be imported in this same step; whether it is ticked is decided at create.
        const keyOffered = known && settings.apiKeys.some((key) => key.provider === provider);
        if (!keyOffered && !warnings.includes("dropped_settings")) {
          warnings = [...warnings, "dropped_settings"];
        }
        routineModel = {
          id: "model",
          title,
          provider,
          modelId,
          status: known ? "needs_key" : "unknown",
        };
      }
    }

    const parsed = CreateRoutineInput.safeParse({
      // Replaced by the new bot's id when the routine is written.
      botId: "pending",
      name: routine.name,
      prompt: routine.prompt,
      ...routine.trigger,
      ...modelFields,
      timezone,
      active: false,
    });
    if (!parsed.success) {
      const file = ["grok_bot", "rakazo"].includes(base.source) ? "routines" : "cron/jobs.json";
      skipped.push({ path: `${file}: ${routine.title}`, reason: "unsupported" });
      continue;
    }
    routineInputs.set(routine.id, parsed.data);
    const { crons, webhookEnabled, githubEnabled, emailSenders, messageProvider } = parsed.data;
    const schedule = crons.length ? `${crons.join(", ")} (${timezone})\n\n` : "";
    const needs: AgentImportNeed[] = [
      { kind: "turn_on" },
      ...(webhookEnabled || githubEnabled ? [{ kind: "webhook" as const }] : []),
      ...(emailSenders ? [{ kind: "email_address" as const }] : []),
      ...(messageProvider
        ? [{ kind: "chat_app" as const, provider: messagingProviderName(messageProvider) }]
        : []),
    ];
    routines.push({
      id: routine.id,
      title: routine.title,
      content: `${schedule}${renameRoutineSkills(routine.prompt, previewSkillNames)}`,
      warnings,
      status: { kind: "needs_setup" as const, needs },
      ...(routineModel ? { model: routineModel } : {}),
    });
  }

  // Shown with the names its skills are saved under, as the chat will show it; the write
  // renames the text as read, under the creation lock.
  // A leftover has no box to tick, so one that looks like it holds a key is never handed to
  // the chat: it is listed as not imported instead.
  const handable = plan.leftovers.filter((item) => !item.containsKey);
  for (const item of plan.leftovers) {
    if (!item.containsKey) continue;
    skipped.push({
      path: `routines: ${looksLikeCredential(item.title) ? "Routine" : item.title}`,
      reason: "contains_key",
    });
  }
  const leftoverInputs = new Map([...handable, ...appLeftovers].map((item) => [item.id, item]));
  const leftovers = [
    ...handable.map((item) => ({
      ...item,
      content: renameRoutineSkillMentions(item.content, previewSkillNames),
    })),
    ...appLeftovers,
  ];

  return {
    plan: { ...plan, model, mcpServers, routines, apiKeys, leftovers, skipped },
    settings,
    leftoverInputs,
    routineInputs,
    mcpConfigs,
    connectedKeyIds,
    allowPersonalMcp: allowServers,
  };
}

/** The user's saved time zone, for routines that don't name one. */
export async function savedTimeZone(prisma: PrismaClient, actor: Actor): Promise<string> {
  const saved = (
    await prisma.user.findUnique({ where: { id: actor.userId }, select: { timezone: true } })
  )?.timezone;
  return saved && isValidTimeZone(saved) ? saved : "UTC";
}

export async function previewAgentImport(
  services: AgentImportServices,
  actor: Actor,
  input: { files: AgentImportFile[]; includeSecrets: boolean; skillFiles: SkillFiles },
): Promise<AgentImportPlan> {
  return (await buildPlan(services, actor, input)).plan;
}

/**
 * A plan model is usable now, or once a key for its provider is selected and it is a valid
 * catalog model. The bot's model and each routine model share this one rule.
 */
function planModelUsable(
  model:
    | { provider: string; modelId: string; status: "ready" | "needs_key" | "unknown" }
    | null
    | undefined,
  keyedProviders: ReadonlySet<string>,
): boolean {
  if (!model) return false;
  return (
    model.status === "ready" ||
    (model.status === "needs_key" &&
      keyedProviders.has(model.provider) &&
      isCatalogModelChoice(model.provider, model.modelId))
  );
}

/** In plan order; unknown or repeated ids are refused. */
function selected<
  T extends { id: string; warnings?: AgentImportWarning[]; status?: { kind: string } },
>(items: T[], ids: string[]): T[] {
  const known = new Set(items.map((item) => item.id));
  const chosen = new Set(ids);
  if (chosen.size !== ids.length || ids.some((id) => !known.has(id))) {
    throw refused("BAD_REQUEST", "selection_mismatch", "The selection does not match the files.");
  }
  const picked = items.filter((item) => chosen.has(item.id));
  if (picked.some((item) => item.warnings?.some((warning) => BLOCKING.has(warning)))) {
    throw refused("BAD_REQUEST", "cannot_run_here", "That MCP server cannot run here.");
  }
  if (picked.some((item) => item.status?.kind === "unsupported")) {
    throw refused("BAD_REQUEST", "cannot_run_here", "That item cannot work here.");
  }
  return picked;
}

/**
 * Re-reads the files (nothing is staged between preview and create), runs every check and
 * encryption, then writes everything and the import record in one transaction.
 */
export async function createImportedBot<PreparedKey>(
  services: AgentImportServices<PreparedKey>,
  actor: Actor,
  input: AgentImportCreateInput,
  signal?: AbortSignal,
): Promise<Bot> {
  const { importKey, ...request } = input;
  const written = await writeImportedBot(
    services,
    actor,
    {
      ...input,
      digest: requestDigest(request),
      build: () => buildPlan(services as AgentImportServices, actor, input),
    },
    signal,
  );
  return written.bot;
}

/**
 * One after another, so each takes a name the ones before it left free. Each gets what a
 * review ticks by default; one refused does not stop the rest.
 */
export async function createImportedBots<PreparedKey>(
  services: AgentImportServices<PreparedKey>,
  actor: Actor,
  input: AgentImportManyInput,
  signal?: AbortSignal,
): Promise<({ bot: Bot } | { error: string; data?: Record<string, unknown> })[]> {
  const results: ({ bot: Bot } | { error: string; data?: Record<string, unknown> })[] = [];
  for (const { importKey, files, workspaceFiles } of input.agents) {
    signal?.throwIfAborted();
    try {
      const request = { files, includeSecrets: false, skillFiles: {} };
      const built = await buildPlan(services as AgentImportServices, actor, request);
      const { plan } = built;
      const name = AgentImportCreateInput.shape.name.safeParse(plan.suggestedName);
      if (!name.success) throw refused("BAD_REQUEST", "name_required", "This bot has no name.");
      const unchecked = new Set(agentImportUncheckedByDefault(plan));
      const allowedWorkspaceIds = new Set((plan.workspaceFiles ?? []).map((file) => file.id));
      for (const id of workspaceFiles ?? []) {
        if (!allowedWorkspaceIds.has(id)) {
          throw refused(
            "BAD_REQUEST",
            "selection_mismatch",
            "The selection does not match the files.",
          );
        }
        unchecked.delete(id);
      }
      const written = await writeImportedBot(
        services,
        actor,
        {
          importKey,
          // The suggested name changes once this bot takes it, so a retry is known by its files.
          digest: requestDigest({ files, ...(workspaceFiles?.length ? { workspaceFiles } : {}) }),
          name: name.data,
          description: plan.suggestedDescription.trim().slice(0, BOT_DESCRIPTION_MAX_LENGTH),
          computerMode: "team",
          selection: agentImportSelection(plan, {
            unchecked,
            destinations: {},
            modelUsable: plan.model?.status === "ready",
          }),
          build: async () => built,
        },
        signal,
      );
      results.push({ bot: written.bot });
    } catch (error) {
      // This module refuses with 4xx ORPCErrors; anything else is a server fault.
      const refusal =
        error instanceof ClientError || (error instanceof ORPCError && error.status < 500);
      if (!refusal) throw error;
      const data = error instanceof ORPCError && isRecord(error.data) ? error.data : undefined;
      results.push({ error: error.message, ...(data ? { data } : {}) });
    }
  }
  return results;
}

/** A bot to create from a plan: an import's files or a template build it. */
type ImportedBotRequest = Pick<
  AgentImportCreateInput,
  "importKey" | "selection" | "name" | "description" | "computerMode" | "color" | "avatarSet"
> & {
  /** Of the request without its key: reusing a key for another request is refused. */
  digest: string;
  build: () => Promise<Built>;
  /** Posted before the checklist, such as cards for apps the bot works with. */
  cards?: MessageBlock[];
  /** Runs first in the create's transaction. */
  beforeWrite?: (tx: Prisma.TransactionClient) => Promise<void>;
};

/** `created` is false when the key's earlier create is returned instead. */
export async function writeImportedBot<PreparedKey>(
  services: AgentImportServices<PreparedKey>,
  actor: Actor,
  input: ImportedBotRequest,
  signal?: AbortSignal,
): Promise<{ bot: Bot; created: boolean }> {
  const owner = { spaceId: actor.spaceId, userId: actor.userId };
  const { importKey, digest } = input;
  const already = async () => {
    if (!importKey) return null;
    const found = await services.prisma.agentImport.findFirst({
      where: { ...owner, importKey },
      select: { botId: true, requestDigest: true },
    });
    if (!found) return null;
    const bot = await services.findBot(actor, found.botId);
    if (found.requestDigest !== digest)
      throw refused(
        "PRECONDITION_FAILED",
        "import_reused",
        "This import was already used with different files or choices.",
        bot?.id,
      );
    return bot;
  };
  const retried = await already();
  if (retried) return { bot: retried, created: false };
  const built = await input.build();
  const { plan, settings, leftoverInputs, routineInputs, mcpConfigs, connectedKeyIds } = built;
  const { reusedSkills } = built;
  const chosen = selected(plan.instructions, input.selection.instructions);
  const instructions = importedInstructions(plan.source, chosen);
  if (instructions.length > BOT_INSTRUCTIONS_MAX_LENGTH) {
    throw refused(
      "BAD_REQUEST",
      "instructions_too_long",
      `Instructions can be at most ${BOT_INSTRUCTIONS_MAX_LENGTH} characters. Import fewer files.`,
    );
  }
  const destinations = new Map<string, AgentImportMemoryDestination>(
    input.selection.memory.map((choice) => [choice.id, choice.destination]),
  );
  const memoryIds = selected(
    plan.memory,
    input.selection.memory.map((choice) => choice.id),
  ).map((item) => item.id);
  const skillIds = selected(plan.skills, input.selection.skills).map((item) => item.id);
  const selectedServers = selected(plan.mcpServers, input.selection.mcpServers).map(
    (item) => mcpConfigs.get(item.id)!,
  );
  const { managedApps, remainingServers } = await partitionManagedImportApps(
    selectedServers,
    services.managedAppCatalog ? () => services.managedAppCatalog!(actor) : undefined,
  );
  // Enforce the personal-MCP policy only on the raw-server route; managed connectors stay allowed.
  // Any selected preset that couldn't match a managed connector (e.g. during an outage) is handed
  // to the bot's chat as a reconnect note instead of being silently dropped.
  const blockedPresetLeftovers =
    built.allowPersonalMcp === false
      ? remainingServers.map((server, index) => ({
          id: `leftover:managed-app:${index}`,
          title: server.title.replace(/\s+/g, " ").slice(0, 80),
          content: "A connected app. Connect it again.",
        }))
      : [];
  const servers = built.allowPersonalMcp === false ? [] : remainingServers;
  const leftovers = selected(plan.leftovers, input.selection.leftovers ?? []).map(
    (item) => leftoverInputs?.get(item.id) ?? item,
  );
  const workspaceFiles = selected(plan.workspaceFiles ?? [], input.selection.workspaceFiles ?? []);
  // A file cannot also be a parent directory. Reject the batch before creating the bot.
  const targets = new Set(workspaceFiles.map((file) => file.path.trim().toLowerCase()));
  // Defense-in-depth: never import unsafe paths or credentials as workspace files.
  for (const file of workspaceFiles) {
    const safePath = isSafeWorkspaceImportPath(file.path);
    if (
      !safePath ||
      safePath
        .toLowerCase()
        .split("/")
        .some((_, i, parts) => i > 0 && targets.has(parts.slice(0, i).join("/"))) ||
      isCredentialWorkspacePath(safePath) ||
      looksLikeCredential(file.content) ||
      file.content.includes("\0")
    ) {
      throw refused(
        "BAD_REQUEST",
        "workspace_file_blocked",
        "That workspace file cannot be imported.",
      );
    }
  }
  // A key whose provider was connected after the preview is still selected; skip it.
  if (new Set(input.selection.apiKeys).size !== input.selection.apiKeys.length) {
    throw refused("BAD_REQUEST", "selection_mismatch", "The selection does not match the files.");
  }
  const keys = selected(
    plan.apiKeys,
    input.selection.apiKeys.filter((id) => !connectedKeyIds.has(id)),
  );
  const keyedProviders = new Set(keys.map((key) => key.provider));
  const model = input.selection.model ? plan.model : null;
  if (input.selection.model && !planModelUsable(model, keyedProviders)) {
    throw refused("BAD_REQUEST", "model_needs_key", "Connect this model's provider first.");
  }
  // Routine model pins depend on the selected keys, so build their inputs now, before the
  // schedule checks below.
  const routines = selected(plan.routines, input.selection.routines).map((item) => {
    const routineInput = routineInputs.get(item.id)!;
    if (item.model && planModelUsable(item.model, keyedProviders)) {
      return CreateRoutineInput.parse({
        ...routineInput,
        modelProvider: item.model.provider,
        modelId: item.model.modelId,
      });
    }
    return routineInput;
  });
  for (const routine of routines) {
    services.assertRoutineSchedule(routine);
    services.routineNextRunAt(routine);
  }

  // A Space that bars members from creating bots refuses before any key or secret is stored.
  if (!(await mayCreateBots(services.prisma, actor))) throw new BotCreationLockedError();
  // A key for the chosen model's provider is checked against that model too.
  const preparedKeys: PreparedKey[] = [];
  for (const key of keys) {
    if (await services.hasModelConnection(actor, key.provider)) continue;
    const apiKey = settings?.keyValues.get(key.provider);
    if (!apiKey) continue;
    preparedKeys.push(
      await services
        .prepareModelKey(
          actor,
          {
            provider: key.provider,
            apiKey,
            modelId: model?.provider === key.provider ? model.modelId : undefined,
          },
          signal,
        )
        .catch((error: unknown) => {
          throw keyCheckFailure(error, key.title);
        }),
    );
  }
  // A Space that limits tools refuses a member's chosen servers before storing their secrets.
  if (servers.length > 0) await assertToolAllowed(services.prisma, actor);
  const preparedServers: { id: string; config: McpServerConfigInput; stored: Stored }[] = [];
  for (const server of servers) {
    // A server renamed to avoid a clash keeps one name everywhere: its name is the new slug.
    const renamed = server.slug !== server.config.slug;
    const config = {
      ...server.config,
      slug: server.slug,
      ...(renamed ? { name: server.slug } : {}),
    };
    preparedServers.push({
      id: server.id,
      config,
      stored: await services.prepareMcpServer(actor, config),
    });
  }

  const record: ImportRecord = { mcpServers: [] };
  const credentials: { provider: string }[] = [];
  const routineRows: Routine[] = [];
  const setup: AgentImportSetupItem[] = [];
  const added: { threadId: string; seq: number }[] = [];
  const announceAdded = async (
    tx: Prisma.TransactionClient,
    botId: string,
    message: { id: string },
    threadId: string,
    blocks: MessageBlock[],
  ) => {
    const event = await appendEventInTransaction(tx, {
      spaceId: actor.spaceId,
      threadId,
      botId,
      type: "thread.message.created",
      payload: { messageId: message.id, role: "bot", blocks },
    });
    added.push({ threadId, seq: event.seq });
  };
  const write = async (tx: Prisma.TransactionClient, botId: string) => {
    // A serialization conflict runs this again: start each attempt clean.
    for (const list of [record.mcpServers, credentials, routineRows, setup, added]) {
      list.length = 0;
    }
    await input.beforeWrite?.(tx);
    for (const prepared of preparedKeys) {
      const credential = await services.writeModelKey(tx, actor, prepared);
      if (credential) credentials.push(credential);
    }
    // The preview may be stale: names are resolved again under the creation lock.
    const taken = await takenNames(tx, actor);
    const resolved = resolveAgentImportNames(plan, taken);
    const memory = resolved.memory
      .filter((item) => memoryIds.includes(item.id))
      .sort((left, right) => curatedRank(left.path) - curatedRank(right.path));
    // Agent context reads newest memory first within a budget: curated documents get the
    // newest times, set explicitly rather than left to clock ticks.
    const now = Date.now();
    for (const [index, item] of memory.entries()) {
      const updatedAt = new Date(now - (memory.length - 1 - index));
      const toBot = destinations.get(item.id) === "bot";
      const path = toBot ? item.path : item.spacePath;
      const seeded =
        toBot && path === MEMORY_INDEX_PATH
          ? await tx.memoryDocument.findFirst({
              where: { ...owner, scope: "bot", botId, path },
              select: { id: true },
            })
          : null;
      const document = seeded
        ? await tx.memoryDocument.update({
            where: { id: seeded.id },
            data: { content: item.content, updatedAt },
          })
        : await tx.memoryDocument.create({
            data: {
              ...owner,
              scope: toBot ? "bot" : "user",
              botId: toBot ? botId : null,
              path,
              content: item.content,
              updatedAt,
            },
          });
      await tx.memoryRevision.create({
        data: { documentId: document.id, revision: document.revision, content: item.content },
      });
    }
    for (const item of resolved.skills.filter((skill) => skillIds.includes(skill.id))) {
      const row = await tx.agentSkill
        .create({
          data: {
            ...owner,
            name: item.name,
            description: item.description,
            content: item.content,
            source: "user",
          },
        })
        .catch(conflict("A skill with that name was just added. Try again."));
      if (item.status.kind === "needs_setup") {
        setup.push({ kind: "skill", name: row.name, needs: item.status.needs });
      }
    }
    // Imported servers are not given to the bot; an approval card lets the user grant them.
    const thread = await tx.thread.findFirstOrThrow({
      where: { ...owner, botId },
      select: { id: true },
    });
    const slugs = new Set(
      (await tx.mcpServer.findMany({ where: availableInSpace(actor), select: { slug: true } })).map(
        (row) => row.slug,
      ),
    );
    if (preparedServers.length > 0) await assertToolAllowed(tx, actor);
    for (const prepared of preparedServers) {
      const slug = freeSlug(prepared.config.slug, slugs);
      const config = {
        ...prepared.config,
        slug,
        ...(slug !== prepared.config.slug ? { name: slug } : {}),
      };
      const row = await services
        .insertMcpServer(tx, actor, config, prepared.stored)
        .catch(conflict("An MCP server with that name was just added. Try again."));
      await allowConnectedTool(tx, actor, mcpServerToolKeys(row));
      const card: MessageBlock[] = [
        {
          kind: "mcp_approval",
          name: row.name,
          serverId: row.id,
          transport: config.transport,
          endpoint: row.endpoint,
          needsOAuth: importedServerNeedsOAuth(config, row.endpoint),
          status: "pending",
        },
      ];
      const cardMessage = await createThreadMessageInTransaction(tx, {
        threadId: thread.id,
        role: "bot",
        blocks: card,
      });
      await announceAdded(tx, botId, cardMessage, thread.id, card);
      const status = plan.mcpServers.find((item) => item.id === prepared.id)?.status;
      const named = (kind: "credentials" | "env") =>
        status?.kind === "needs_setup"
          ? status.needs.flatMap((need) => (need.kind === kind ? need.names : []))
          : [];
      record.mcpServers.push({
        id: row.id,
        credentials: named("credentials"),
        env: named("env"),
        unverifiable:
          status?.kind === "needs_setup" &&
          status.needs.some((need) => need.kind === "program" || need.kind === "local_paths"),
      });
      if (status?.kind === "needs_setup") {
        setup.push({ kind: "mcp", serverId: row.id, name: row.slug, needs: status.needs });
      }
    }
    const renamed = importedSkillNames(taken.skillNames, plan, resolved, skillIds, reusedSkills);
    const rewritten = instructions ? renameRoutineSkillMentions(instructions, renamed) : "";
    // The editor sends the saved instructions back, so any past the limit could not be edited.
    if (rewritten.length > BOT_INSTRUCTIONS_MAX_LENGTH)
      throw refused("BAD_REQUEST", "instructions_too_long", RENAMED_INSTRUCTIONS_TOO_LONG);
    if (rewritten && rewritten !== instructions)
      await tx.bot.update({ where: { id: botId }, data: { instructions: rewritten } });
    for (const routine of routines) {
      const routineInput = {
        ...routine,
        botId,
        prompt: renameRoutineSkills(routine.prompt, renamed),
      };
      const row = await tx.routine.create({
        data: services.routineRowData(actor, routineInput, services.routineNextRunAt(routineInput)),
      });
      routineRows.push(row);
      setup.push({ kind: "routine", routineId: row.id, name: row.name });
    }
    if (plan.model?.status === "needs_key" && !model) {
      setup.push({
        kind: "model",
        title: plan.model.title,
        provider: plan.model.provider,
        providerName: plan.model.providerName,
      });
    }
    const managedCards = managedApps.filter((entry) => !entry.connected).map(appConnectCard);
    const cards = [...(input.cards ?? []), ...managedCards];
    if (cards.length) {
      const message = await createThreadMessageInTransaction(tx, {
        threadId: thread.id,
        role: "bot",
        blocks: cards,
      });
      await announceAdded(tx, botId, message, thread.id, cards);
    }
    if (setup.length) {
      const checklist: MessageBlock[] = [{ kind: "import_setup", items: setup }];
      const message = await createThreadMessageInTransaction(tx, {
        threadId: thread.id,
        role: "bot",
        blocks: checklist,
      });
      await announceAdded(tx, botId, message, thread.id, checklist);
    }
    // A leftover names a renamed skill as its created routines do.
    const handedOver = [
      ...leftovers.map((item) => ({
        ...item,
        content: renameRoutineSkillMentions(item.content, renamed),
      })),
      ...blockedPresetLeftovers,
    ];
    for (const text of handedOver.length ? agentImportLeftoverMessages(handedOver) : []) {
      const blocks: MessageBlock[] = [{ kind: "text", text }];
      const message = await createThreadMessageInTransaction(tx, {
        threadId: thread.id,
        role: "bot",
        blocks,
      });
      await announceAdded(tx, botId, message, thread.id, blocks);
    }
    await tx.agentImport.create({
      data: {
        ...owner,
        botId,
        source: plan.source,
        importKey: importKey ?? null,
        requestDigest: digest,
        created: record as unknown as Prisma.InputJsonValue,
      },
    });
  };
  let bot: Bot;
  try {
    bot = await services.createBot(actor, {
      name: input.name,
      description: input.description,
      instructions,
      notifyOnFinish: true,
      color: input.color ?? settings?.appearance?.color,
      avatarSet: input.avatarSet ?? settings?.appearance?.avatarSet,
      computerMode: input.computerMode,
      modelProvider: model?.provider ?? null,
      modelId: model?.modelId ?? null,
      seed: write,
    });
  } catch (error) {
    // Two requests with one import key: the second's transaction lost the race.
    const winner = isUniqueViolation(error) ? await already() : null;
    if (!winner) throw error;
    return { bot: winner, created: false };
  }
  const settle = (label: string) => (error: unknown) => {
    getLogger().error(label, error);
  };
  // Nothing may fail the import after its commit: failures are logged and left to the
  // existing recovery. MCP servers are not probed before the user approves them.
  for (const credential of credentials) {
    try {
      services.afterModelKey(credential.provider);
    } catch (error) {
      settle("imported key catalog refresh")(error);
    }
  }
  for (const event of added) {
    await services.notifyThread(event.threadId, event.seq).catch(settle("imported card notice"));
  }
  const thread = bot.threadId ? { id: bot.threadId } : null;
  for (const row of routineRows) {
    await services
      .announceRoutine(actor, { id: bot.id, thread }, row)
      .catch(settle("imported routine notice"));
  }
  if (workspaceFiles.length > 0 && services.writeWorkspaceFiles) {
    await services
      .writeWorkspaceFiles(
        actor,
        bot.id,
        workspaceFiles.map((file) => ({ path: file.path, content: file.content })),
      )
      .catch(settle("imported workspace files"));
  }
  return { bot, created: true };
}

/** The provider's own error text is never passed on: it can echo details of the request. */
function keyCheckFailure(error: unknown, providerName: string) {
  if (signalAborted(error)) return error;
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  const reason: AgentImportErrorReason = message.includes("rejected")
    ? "key_rejected"
    : message.includes("could not verify")
      ? "key_unverified"
      : "key_check_failed";
  return new ORPCError("BAD_REQUEST", {
    message: `The ${providerName} API key could not be connected.`,
    data: { reason, provider: providerName },
  });
}

function signalAborted(error: unknown): boolean {
  return isAbortError(error) || isTimeoutError(error);
}

function refused(
  code: "BAD_REQUEST" | "CONFLICT" | "NOT_FOUND" | "PRECONDITION_FAILED",
  reason: AgentImportErrorReason,
  message: string,
  botId?: string,
) {
  return new ORPCError(code, { message, data: botId ? { reason, botId } : { reason } });
}

function conflict(message: string) {
  return (error: unknown): never => {
    if (isUniqueViolation(error)) throw refused("CONFLICT", "name_just_taken", message);
    throw error;
  };
}

function freeSlug(slug: string, used: Set<string>): string {
  let candidate = slug;
  for (let n = 2; used.has(candidate); n += 1) {
    const tail = `-${n}`;
    candidate = `${slug.slice(0, 64 - tail.length)}${tail}`;
  }
  used.add(candidate);
  return candidate;
}

/** Daily logs and other notes first (in plan order, oldest first), then USER.md, then MEMORY.md. */
function curatedRank(path: string): number {
  return path === MEMORY_INDEX_PATH ? 2 : path === "USER.md" ? 1 : 0;
}
