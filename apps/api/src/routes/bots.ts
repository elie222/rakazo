import { ORPCError } from "@orpc/server";
import {
  accountVaultSpaces,
  archiveBot,
  carriedBotModelPin,
  defaultVaultItemTitle,
  forgetBotSecret,
  forgetPageShareSecrets,
  groupsRemovedByDeletingBot,
  importedLoginValue,
  isSecretAlreadySaved,
  LoginAlreadySavedError,
  listVaultItems,
  listVaultItemUses,
  newVaultItemName,
  normalizeSecretDestination,
  pageUrlOrigin,
  refreshProviderLogins,
  relabelVaultItem,
  revealBotSecret,
  SpaceVaultNotInUseError,
  stopCancelledGroupRuns,
  storeBotSecret,
  storeBotWebhookKey,
  switchBotComputer,
  VaultFullError,
  VaultItemRefusedError,
  VaultRetryError,
  wakeRun,
} from "@rakazo/adapters";
import type {
  Actor,
  Bot,
  BotSecretMetadata,
  SettingsScope,
  UpdateBotInput,
  VaultImportInput,
  VaultImportReason,
  VaultImportResult,
  VaultPutInput,
} from "@rakazo/contracts";
import {
  BotAvatarSetSchema,
  BotSecretAuth,
  botInboundPath,
  botInboundUrl,
  disabledBuiltinToolSet,
  noneSkipped,
  resolveBotAvatarSet,
  VaultPolicy,
  vaultImportLogin,
  vaultImportOrigin,
} from "@rakazo/contracts";
import { ClientError, displayName } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  botAsSeenBy,
  botChatMutedFor,
  botModelCredentialAfter,
  botProfileLabelsChanged,
  commitBotUpdate,
  IsolationError,
  isRecordNotFound,
  recordSecurityEvent,
  restoreBotUnderComputerQuota,
  runAsSystem,
  setBotNotifyFor,
  settingsTarget,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { managedAppCatalog } from "../account/onboarding.js";
import { requireIdentityConfirmation } from "../auth/identity-confirmation.js";
import type { AgentImportServices } from "../bots/agent-import.js";
import {
  agentImportSetupState,
  createImportedBot,
  createImportedBots,
  previewAgentImport,
} from "../bots/agent-import.js";
import { deleteAgentSecret, listAgentSecrets, putAgentSecret } from "../bots/agent-secrets.js";
import { validateBotModelUpdate } from "../bots/bot-model-update.js";
import { loadBotForRemoval } from "../bots/bot-removal.js";
import { createBotFromTemplate, listBotTemplates } from "../bots/bot-templates.js";
import { botIntroPrompt } from "../bots/hidden-turns.prompt.js";
import {
  botEmailAddress,
  botEmailAddresses,
  claimBotEmailAddress,
} from "../email/bot-email-address.js";
import type { RouterDeps } from "../router.js";
import { resumeRoutinesAfterRestore } from "../routines/routine-resume.js";
import { changedBotSettings } from "../telemetry/bot-setting-analytics.js";
import { purgeClearedThreadMemory } from "../threads/thread-memory.js";
import { loadMessagePage } from "../threads/thread-message-pages.js";
import { botUpdateData } from "./bot-update-data.js";
import type { RouterContext } from "./context.js";
import { computerContext, modelSetup, THREAD_MESSAGE_PAGE_SIZE } from "./shared.js";

function vaultScope(actor: Actor, vault?: SettingsScope, everySpace?: boolean) {
  return {
    userId: actor.userId,
    spaceId: actor.spaceId,
    vault,
    ...(everySpace ? { everySpace } : {}),
  };
}

/**
 * Save a vault item. One without a name is new and gets a free name from its title. One already
 * saved under the name keeps its value when none is given, so its title or note can change alone.
 */
async function saveVaultCredential(
  deps: RouterDeps,
  scope: ReturnType<typeof vaultScope>,
  input: Pick<
    VaultPutInput,
    "destination" | "value" | "title" | "note" | "policy" | "allBots" | "botIds" | "alsoOn"
  >,
) {
  const { name } = input.destination;
  const bots = { allBots: input.allBots, botIds: input.botIds };
  if (input.value === undefined) {
    if (!name) throw new ORPCError("BAD_REQUEST", { message: "A new item needs its value" });
    const labels = {
      title: input.title,
      note: input.note,
      policy: input.policy,
      bots,
      alsoOn: input.alsoOn,
    };
    if (!(await relabelVaultItem(deps.prisma, scope, name, labels))) {
      throw new ORPCError("NOT_FOUND", { message: "Credential not found" });
    }
    return vaultItemDto(deps, scope, name);
  }
  const { value } = input;
  // A pasted page URL is saved under its site. One with a username or password is left
  // as typed, so the origin rule turns it down and the person can fix it.
  const site = pageUrlOrigin(input.destination.origin, { allowUserinfo: false, maxLength: 2048 });
  const store = (itemName: string, createOnly: boolean) =>
    storeBotSecret({
      prisma: deps.prisma,
      secretStore: deps.secrets,
      scope,
      destination: { ...input.destination, name: itemName, ...(site ? { origin: site } : {}) },
      plaintext: value,
      title: input.title,
      note: input.note,
      policy: input.policy,
      bots,
      alsoOn: input.alsoOn,
      createOnly,
    });
  if (name) {
    await store(name, false);
    return vaultItemDto(deps, scope, name);
  }
  const base = input.title || defaultVaultItemTitle(input.destination, value);
  const fresh = await createVaultItem(deps, scope, base, input.destination.auth.type, (item) =>
    store(item, true),
  );
  return vaultItemDto(deps, scope, fresh);
}

/**
 * A new item is named from its title. It is only ever created, so another save that took the
 * same name a moment earlier is never replaced; this one takes the next free name.
 */
async function createVaultItem(
  deps: RouterDeps,
  scope: ReturnType<typeof vaultScope>,
  base: string,
  type: string,
  store: (name: string) => Promise<unknown>,
): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const fresh = await newVaultItemName(deps.prisma, scope, base, type);
    try {
      await store(fresh);
      return fresh;
    } catch (error) {
      if (attempt >= 2 || !isSecretAlreadySaved(error)) throw error;
    }
  }
}

/** Save each login read from an export as a new item, one at a time under the vault lock. */
async function importVaultLogins(
  deps: RouterDeps,
  actor: Actor,
  input: VaultImportInput,
): Promise<VaultImportResult> {
  // Resolved here, so each event names the vault the logins went to.
  const vault = await settingsTarget(deps.prisma, actor, "credentials", input.scope);
  const scope = vaultScope(actor, vault);
  const skipped = noneSkipped();
  let added = 0;
  const usernames = new Map<string, string>();
  // Once a login doesn't fit, nor does any after it, so they are counted without asking again.
  let full = false;
  const notSaved: VaultImportResult["notSaved"] = [];
  const skip = (index: number, reason: VaultImportReason) => {
    skipped[reason]++;
    notSaved.push({ index, reason });
  };
  for (const [index, row] of input.rows.entries()) {
    // Read as a site the way the app reads an export, so the same site is found already saved.
    const origin = vaultImportOrigin(row.origin);
    if (!origin) skip(index, "notHttps");
    else if (!row.password) skip(index, "noPassword");
    else if (full) skip(index, "limit");
    else {
      const destination = { origin, auth: { type: "login" as const } };
      try {
        const plaintext = importedLoginValue(vaultImportLogin(row));
        const base = row.title || defaultVaultItemTitle(destination, plaintext);
        await createVaultItem(deps, scope, base, "login", (item) =>
          storeBotSecret({
            prisma: deps.prisma,
            secretStore: deps.secrets,
            scope,
            destination: { ...destination, name: item },
            plaintext,
            title: row.title,
            createOnly: true,
            newLoginOnly: usernames,
            expectedDefaultVault: input.scope === undefined ? vault : undefined,
          }),
        );
        added++;
        await recordSecurityEvent({
          type: "credential.created",
          userId: actor.userId,
          spaceId: actor.spaceId,
          metadata: { procedure: "vault.import", kind: "vault_credential", scope: vault },
        });
      } catch (error) {
        if (error instanceof LoginAlreadySavedError) skip(index, "duplicate");
        else if (error instanceof VaultFullError) {
          full = true;
          skip(index, "limit");
        }
        // No login can be saved here, or a saved one may be this one and can't be read for now:
        // stop, as a retry is safe.
        else if (error instanceof SpaceVaultNotInUseError || error instanceof VaultRetryError)
          throw error;
        else if (error instanceof VaultItemRefusedError) skip(index, "invalid");
        else throw error;
      }
    }
  }
  return { added, skipped, notSaved };
}

async function vaultItemDto(
  deps: RouterDeps,
  scope: ReturnType<typeof vaultScope>,
  name: string,
): Promise<BotSecretMetadata> {
  const [row] = await listVaultItems(deps.prisma, deps.secrets, scope, name);
  if (!row) throw new ORPCError("CONFLICT", { message: "Credential was not saved" });
  return botSecretMetadataDto(row);
}

function botSecretMetadataDto(
  row: Awaited<ReturnType<typeof listVaultItems>>[number],
): BotSecretMetadata {
  const policy = VaultPolicy.catch("allow").parse(row.policy);
  // Unreadable or no-longer-storable destinations become auth:null so the owner UI stays remove-only.
  const parsed = BotSecretAuth.safeParse(row.auth);
  let auth: BotSecretMetadata["auth"] = null;
  if (parsed.success) {
    try {
      normalizeSecretDestination({ name: row.name, origin: row.origin, auth: parsed.data });
      auth = parsed.data;
    } catch {
      auth = null;
    }
  }
  return {
    name: row.name,
    origin: row.origin,
    auth,
    title: row.title,
    note: row.note,
    ...(row.preview ? { preview: row.preview } : {}),
    policy,
    allBots: row.allBots,
    botIds: row.botIds,
    ...(auth?.type === "login" ? { alsoOn: row.alsoOn ?? [] } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Creating a bot asks only for a name and a look, so one hidden-prompt turn greets the user and
 * asks what the bot is for. The executor limits the "created" trigger to that question and the
 * bot's own profile, and answering resumes the run as the user's turn.
 */
export async function enqueueBotIntroRun(deps: RouterDeps, actor: Actor, bot: Bot): Promise<void> {
  const threadId = bot.threadId;
  if (!threadId) return;
  // In the scripted test/eval runtime an automatic run would compete with the harness's next
  // queued response.
  if (deps.env.agentRuntime === "scripted") return;
  if ((await modelSetup(deps, actor)).needsModel) return;
  const [user, space] = await Promise.all([
    deps.prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } }),
    deps.prisma.space.findUnique({
      where: { id: actor.spaceId },
      select: { name: true, isDefault: true },
    }),
  ]);
  const prompt = botIntroPrompt({
    userName: displayName(user?.name, ""),
    spaceName: space && !space.isDefault ? space.name.trim() || null : null,
    disabledBuiltinTools: bot.disabledBuiltinTools ?? [],
  });
  const run = await deps.prisma.$transaction(async (tx) => {
    // An idempotent create (spawnKey) returns the bot it already made; it gets one intro.
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
    if (await tx.run.findFirst({ where: { botId: bot.id }, select: { id: true } })) return null;
    const task = await tx.task.create({
      data: {
        spaceId: actor.spaceId,
        botId: bot.id,
        threadId,
        userId: actor.userId,
        prompt,
        status: "queued",
      },
    });
    return tx.run.create({
      data: {
        spaceId: actor.spaceId,
        botId: bot.id,
        threadId,
        taskId: task.id,
        userId: actor.userId,
        status: "queued",
        trigger: "created",
      },
      select: { id: true },
    });
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (run) await wakeRun(deps.jobs, run.id);
}

export function botsRoutes(ctx: RouterContext) {
  const { deps, repos, botModelValidation, removeBot, agentImportServices, groupRepos, authed } =
    ctx;
  return {
    bots: {
      list: authed.bots.list.handler(async ({ context }) => repos.listBots(context.actor)),
      listArchived: authed.bots.listArchived.handler(async ({ context }) =>
        repos.listBots(context.actor, { archived: true }),
      ),
      get: authed.bots.get.handler(async ({ context, input }) => {
        const found = await repos.getBotView(context.actor, input.botId);
        return { ...found, meetingsEnabled: await deps.meetings?.visible(context.actor, found.id) };
      }),
      create: authed.bots.create.handler(async ({ context, input }) => {
        // Older apps always send Original, which would pin every new bot to it.
        const { avatarSet: _ignored, ...request } = input;
        const bot = await repos.createBot(context.actor, request);
        await enqueueBotIntroRun(deps, context.actor, bot).catch((error) => {
          getLogger().error("bot intro run enqueue", error);
        });
        return bot;
      }),
      importPreview: authed.bots.importPreview.handler(async ({ context, input }) =>
        previewAgentImport(agentImportServices as AgentImportServices, context.actor, input),
      ),
      // An imported bot starts inert: no intro run, paused routines, unapproved servers.
      importCreate: authed.bots.importCreate.handler(async ({ context, input }) =>
        createImportedBot(agentImportServices, context.actor, input, context.signal),
      ),
      importMany: authed.bots.importMany.handler(async ({ context, input }) =>
        createImportedBots(agentImportServices, context.actor, input, context.signal),
      ),
      importSetupState: authed.bots.importSetupState.handler(async ({ context, input }) =>
        agentImportSetupState(agentImportServices as AgentImportServices, context.actor, input),
      ),
      templates: authed.bots.templates.handler(async ({ context }) =>
        listBotTemplates(agentImportServices, context.actor),
      ),
      // Like an import, the bot starts inert: no intro run, and its routines are paused.
      createFromTemplate: authed.bots.createFromTemplate.handler(async ({ context, input }) =>
        createBotFromTemplate(
          agentImportServices,
          () => managedAppCatalog(deps.connectors, context.actor, "bots.createFromTemplate"),
          context.actor,
          input,
          context.signal,
        ),
      ),
      duplicate: authed.bots.duplicate.handler(async ({ context, input }) => {
        const source = await repos.getBot(context.actor, input.botId);
        const duplicate = await repos.createBot(context.actor, {
          name: duplicateBotName(source.name),
          description: source.description,
          instructions: source.instructions,
          notifyOnFinish: source.notifyOnFinish,
          dailyCheckIns: source.dailyCheckIns,
          color: source.color,
          avatarSet: resolveBotAvatarSet(source.avatarSet),
          avatarSetPinned: source.avatarSetPinned,
          computerMode: source.computer?.scope === "dedicated" ? "dedicated" : "team",
          ...carriedBotModelPin(source),
          disabledBuiltinTools: source.disabledBuiltinTools,
          replyMode: source.replyMode,
        });
        const assignments = await deps.prisma.botMcpServer.findMany({
          where: {
            botId: source.id,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
          },
        });
        if (assignments.length) {
          await deps.prisma.botMcpServer.createMany({
            data: assignments.map((assignment) => ({
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              botId: duplicate.id,
              serverId: assignment.serverId,
              allowAllTools: assignment.allowAllTools,
              allowedTools: assignment.allowedTools as Prisma.InputJsonValue,
            })),
          });
        }
        return duplicate;
      }),
      reorder: authed.bots.reorder.handler(async ({ context, input }) => {
        await repos.reorderBots(context.actor, input.botIds, input.expectedBotIds);
        return { ok: true as const };
      }),
      update: authed.bots.update.handler(async ({ context, input }) => {
        const existing = await repos.getBot(context.actor, input.botId);
        const expectedTools = input.expectedDisabledBuiltinTools;
        if (expectedTools) {
          const current = disabledBuiltinToolSet(existing.disabledBuiltinTools);
          if (
            expectedTools.length !== current.size ||
            expectedTools.some((tool) => !current.has(tool))
          ) {
            throw new ClientError("CONFLICT", "Tool settings changed. Try again.");
          }
        }
        if (input.sectionId) {
          const section = await deps.prisma.botSection.findFirst({
            where: {
              id: input.sectionId,
              spaceId: context.actor.spaceId,
            },
            select: { id: true },
          });
          if (!section) throw new IsolationError();
        }
        const { modelPatch, thinkingLevel } = await validateBotModelUpdate(
          botModelValidation(context.actor),
          context.actor,
          existing,
          input,
        );
        if (!existing.thread) throw new IsolationError();
        const owner =
          input.avatarSet || input.followDefaultAvatarSet
            ? await deps.prisma.user.findUniqueOrThrow({
                where: { id: existing.userId },
                select: { botAvatarSet: true },
              })
            : undefined;
        const avatarSet = input.followDefaultAvatarSet
          ? resolveBotAvatarSet(owner?.botAvatarSet)
          : input.avatarSet;
        const compareAvatar =
          input.expectedColor !== undefined || input.expectedAvatarSet !== undefined;
        // Notifications are each member's own, so compare with the caller's own mute.
        const before =
          input.notifyOnFinish === undefined
            ? existing
            : await botAsSeenBy(
                deps.prisma,
                { botId: input.botId, userId: context.actor.userId },
                existing,
              );
        const data = botUpdateData(input, {
          avatarSet,
          avatarSetPinned: owner && avatarSet !== resolveBotAvatarSet(owner.botAvatarSet),
          modelPatch,
          // The change was validated above against the allowed levels.
          thinkingLevel: thinkingLevel as UpdateBotInput["thinkingLevel"],
        });
        const expectedModel =
          modelPatch || thinkingLevel !== undefined
            ? {
                modelProvider: existing.modelProvider,
                modelId: existing.modelId,
                modelCredentialId: existing.modelCredentialId ?? null,
                thinkingLevel: existing.thinkingLevel,
              }
            : undefined;
        // A mute alone is the member's own: the shared bot and its updatedAt stay as they are.
        // Installed apps resend the switch on every save, so only a real change is recorded: an
        // unchanged value must not turn into an explicit choice or a shared update.
        const notifyNow =
          input.notifyOnFinish === undefined
            ? undefined
            : !(await botChatMutedFor(
                deps.prisma,
                { botId: input.botId, userId: context.actor.userId },
                existing,
              ));
        const muteChanged =
          input.notifyOnFinish !== undefined && input.notifyOnFinish !== notifyNow;
        const writesShared =
          Object.values(data).some((value) => value !== undefined) ||
          input.expectedInstructions !== undefined ||
          input.expectedSettings !== undefined ||
          compareAvatar ||
          expectedTools ||
          expectedModel !== undefined;
        if (writesShared) {
          const updated = await commitBotUpdate({
            prisma: deps.prisma,
            notify: (threadId, seq) => deps.events.notify(threadId, seq),
            spaceId: context.actor.spaceId,
            threadId: existing.thread.id,
            botId: input.botId,
            emitBotUpdated:
              botProfileLabelsChanged({ ...input, avatarSet }) ||
              input.expectedSettings !== undefined ||
              input.dailyCheckIns !== undefined ||
              input.replyMode !== undefined,
            expectedInstructions: input.expectedInstructions,
            expectedModel,
            expectedSettings: {
              ...input.expectedSettings,
              color: input.expectedColor,
              avatarSet: input.expectedAvatarSet,
            },
            expectedUserAvatarSet: owner
              ? { userId: existing.userId, botAvatarSet: owner.botAvatarSet }
              : undefined,
            expectedDisabledBuiltinTools: expectedTools ? existing.disabledBuiltinTools : undefined,
            // The caller's mute lands with the profile, so a failed save changes neither.
            ownNotify: muteChanged
              ? { userId: context.actor.userId, notify: input.notifyOnFinish! }
              : undefined,
            data,
          }).catch((error) => {
            if (expectedTools && isRecordNotFound(error))
              throw new ClientError("CONFLICT", "Tool settings changed. Try again.");
            if (compareAvatar && isRecordNotFound(error))
              throw new ClientError("CONFLICT", "Avatar changed. Open the editor again.");
            if (input.expectedSettings && isRecordNotFound(error))
              throw new ClientError(
                "CONFLICT",
                "Settings changed; review the current settings first.",
              );
            if (expectedModel && isRecordNotFound(error))
              throw new ClientError("CONFLICT", "Model settings changed. Try again.");
            throw error;
          });
          if (!updated) throw new ClientError("CONFLICT", "Avatar changed. Open the editor again.");
        }
        if (muteChanged && !writesShared)
          await setBotNotifyFor(
            deps.prisma,
            { botId: input.botId, spaceId: context.actor.spaceId, userId: context.actor.userId },
            input.notifyOnFinish!,
          );
        for (const setting of changedBotSettings(before, input)) {
          deps.analytics?.capture(context.actor.userId, { name: "bot_setting_changed", setting });
        }
        return repos.getBotView(context.actor, input.botId);
      }),
      restoreInstructions: authed.bots.restoreInstructions.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        if (!bot.thread) throw new IsolationError();
        await commitBotUpdate({
          prisma: deps.prisma,
          notify: (threadId, seq) => deps.events.notify(threadId, seq),
          spaceId: context.actor.spaceId,
          threadId: bot.thread.id,
          botId: bot.id,
          data: {},
          emitBotUpdated: true,
          expectedInstructions: input.expectedInstructions,
          instructionRestore: { versionId: input.versionId, undo: input.undo },
        });
        return repos.getBotView(context.actor, input.botId);
      }),
      setComputer: authed.bots.setComputer.handler(async ({ context, input }) => {
        const { bot, switched } = await switchBotComputer(
          { ...deps, repos },
          context.actor,
          input.botId,
          input.mode,
        );
        if (switched)
          deps.analytics?.capture(context.actor.userId, {
            name: "bot_setting_changed",
            setting: "computer",
          });
        return bot;
      }),
      archive: authed.bots.archive.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId, { includeArchived: true });
        await archiveBot(
          {
            prisma: deps.prisma,
            sandbox: deps.sandbox,
            home: deps.home,
            jobs: deps.jobs,
            events: deps.events,
            artifacts: deps.artifacts,
            dataDir: deps.dataDir,
          },
          bot,
          computerContext(context.actor, bot.id, "archive"),
        );
        return { ok: true as const };
      }),
      restore: authed.bots.restore.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId, { includeArchived: true });
        if (!bot.archivedAt) {
          // Finishes a restore that brought the bot back but stopped before its routines.
          await resumeRoutinesAfterRestore(deps, context.actor.userId, [bot.id]);
          return { ok: true as const };
        }
        if (bot.computer) {
          // The limit is the computer's owner's: a shared Team Computer is the space owner's.
          await restoreBotUnderComputerQuota(deps.prisma, {
            userId: bot.computer.userId,
            botId: bot.id,
            computerId: bot.computer.id,
          });
        } else {
          await deps.prisma.bot.update({ where: { id: bot.id }, data: { archivedAt: null } });
        }
        await resumeRoutinesAfterRestore(deps, context.actor.userId, [bot.id]);
        return { ok: true as const };
      }),
      remove: authed.bots.remove.handler(async ({ context, input }) => {
        const result = await removeBot(context.actor, input.botId, {
          deleteMemories: input.deleteMemories,
        });
        return { ok: true as const, ...result };
      }),
      removePreview: authed.bots.removePreview.handler(async ({ context, input }) => {
        const bot = await loadBotForRemoval(deps.prisma, repos, context.actor, input.botId);
        return groupsRemovedByDeletingBot(deps.prisma, bot.id);
      }),
      emailAddress: authed.bots.emailAddress.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        // The address and its inbox are the owner's: other members of the Space never see it.
        if (bot.userId !== context.actor.userId) return null;
        return botEmailAddress(deps.prisma, deps.env.inboundEmailDomain, bot.id);
      }),
      emailAddresses: authed.bots.emailAddresses.handler(async ({ context }) =>
        botEmailAddresses(deps.prisma, deps.env.inboundEmailDomain, context.actor),
      ),
      claimEmailAddress: authed.bots.claimEmailAddress.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        if (bot.userId !== context.actor.userId) throw new ORPCError("FORBIDDEN");
        return claimBotEmailAddress(deps.prisma, deps.env.inboundEmailDomain, bot.id, input.name);
      }),
      rotateWebhookSecret: authed.bots.rotateWebhookSecret.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        // Webhook runs act as the bot's creator, so only the creator can issue its secret.
        if (bot.userId !== context.actor.userId) throw new ORPCError("FORBIDDEN");
        const plaintext = await storeBotWebhookKey(
          { prisma: deps.prisma, secretStore: deps.secrets },
          bot,
          {
            operationId: "bots.rotateWebhookSecret",
            traceId: "bots.rotateWebhookSecret",
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            signal: context.signal ?? new AbortController().signal,
          },
          { replace: true },
        );
        if (!plaintext) throw new ClientError("NOT_FOUND", "Not Found");
        return {
          secret: plaintext,
          path: botInboundPath(bot.id, "webhook"),
          webhookConfigured: true as const,
        };
      }),
      ensureWebhookSecret: authed.bots.ensureWebhookSecret.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        const existing = {
          path: botInboundPath(bot.id, "webhook"),
          webhookConfigured: true as const,
        };
        if (bot.userId !== context.actor.userId) {
          // Any member can add a webhook to their routine on a bot that has a key; only making one
          // is the creator's.
          const current = await deps.prisma.bot.findUnique({
            where: { id: bot.id },
            select: { webhookSecretId: true },
          });
          if (current?.webhookSecretId) return existing;
          throw new ClientError("FORBIDDEN", "Only the bot's creator can set its webhook key.");
        }
        // Without `replace`, a key the bot already has is kept, and of two calls at once only one
        // saves its key, so a device that asks again never revokes one in use.
        const created = await storeBotWebhookKey(
          { prisma: deps.prisma, secretStore: deps.secrets },
          bot,
          {
            operationId: "bots.ensureWebhookSecret",
            traceId: "bots.ensureWebhookSecret",
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            signal: context.signal ?? new AbortController().signal,
          },
          { replace: false },
        );
        if (created) {
          // Audited here rather than in the table, so a call that keeps the key records nothing.
          await recordSecurityEvent({
            type: "credential.created",
            userId: context.actor.userId,
            spaceId: context.actor.spaceId,
            metadata: { procedure: "bots.ensureWebhookSecret", kind: "webhook", botId: bot.id },
          });
        } else {
          // Nothing saved: the bot kept its key, or was deleted while the new one was sealed.
          const current = await deps.prisma.bot.findUnique({
            where: { id: bot.id },
            select: { webhookSecretId: true },
          });
          if (!current?.webhookSecretId) throw new ClientError("NOT_FOUND", "Not Found");
        }
        return {
          ...(created ? { secret: created } : {}),
          path: botInboundPath(bot.id, "webhook"),
          webhookConfigured: true as const,
        };
      }),
      revealWebhookSecret: authed.bots.revealWebhookSecret.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        // Only the creator can issue the secret, so only the creator can read it back. Checked
        // first, so another member is never asked to confirm their identity for nothing.
        if (bot.userId !== context.actor.userId) throw new ORPCError("FORBIDDEN");
        await requireIdentityConfirmation(deps.auth, context);
        const stored = bot.webhookSecretId
          ? await deps.prisma.secret.findFirst({
              where: {
                id: bot.webhookSecretId,
                userId: context.actor.userId,
                spaceId: context.actor.spaceId,
                kind: "webhook",
              },
              select: { id: true, ciphertext: true },
            })
          : null;
        if (!stored) throw new ORPCError("NOT_FOUND", { message: "Webhook key not found" });
        const secret = await deps.secrets.load(stored.ciphertext, stored.id);
        // A rotation can commit while this decrypts; never hand back a key it has revoked.
        const current = await deps.prisma.bot.findUnique({
          where: { id: bot.id },
          select: { webhookSecretId: true },
        });
        if (current?.webhookSecretId !== stored.id) {
          throw new ORPCError("CONFLICT", { message: "The webhook key just changed" });
        }
        await recordSecurityEvent({
          type: "credential.revealed",
          userId: context.actor.userId,
          spaceId: context.actor.spaceId,
          metadata: { procedure: "bots.revealWebhookSecret", kind: "webhook", botId: bot.id },
        });
        const origin = deps.env.publishedInboundOrigin;
        return origin ? { secret, url: botInboundUrl(origin, bot.id, "webhook") } : { secret };
      }),
    },
    groups: {
      create: authed.groups.create.handler(async ({ context, input }) =>
        groupRepos.createGroup(context.actor, input),
      ),
      list: authed.groups.list.handler(async ({ context }) => groupRepos.listGroups(context.actor)),
      listArchived: authed.groups.listArchived.handler(async ({ context }) =>
        groupRepos.listGroups(context.actor, { archived: true }),
      ),
      get: authed.groups.get.handler(async ({ context, input }) => {
        const group = await groupRepos.getGroup(context.actor, input.groupId);
        return {
          ...groupRepos.mapGroup(group),
          messages: (
            await loadMessagePage(
              deps.prisma,
              group.thread!.id,
              undefined,
              THREAD_MESSAGE_PAGE_SIZE,
            )
          ).messages,
        };
      }),
      duplicate: authed.groups.duplicate.handler(async ({ context, input }) => {
        const source = await groupRepos.getGroup(context.actor, input.groupId);
        return groupRepos.createGroup(context.actor, {
          name: duplicateBotName(source.name),
          botIds: source.members.flatMap((member) => (member.bot ? [member.bot.id] : [])),
        });
      }),
      update: authed.groups.update.handler(async ({ context, input }) => {
        if (input.sectionId) {
          const section = await deps.prisma.botSection.findFirst({
            where: {
              id: input.sectionId,
              spaceId: context.actor.spaceId,
            },
            select: { id: true },
          });
          if (!section) throw new IsolationError();
        }
        const updated = await groupRepos.updateGroup(context.actor, input);
        await stopCancelledGroupRuns(deps, context.actor, updated);
        return updated.group;
      }),
      archive: authed.groups.archive.handler(async ({ context, input }) => {
        const archived = await groupRepos.archiveGroup(context.actor, input.groupId);
        await stopCancelledGroupRuns(deps, context.actor, archived);
        return { ok: true as const };
      }),
      restore: authed.groups.restore.handler(async ({ context, input }) => {
        await groupRepos.restoreGroup(context.actor, input.groupId);
        // Its archived bots came back with it, and so do the routines archiving them turned off.
        const members = await deps.prisma.chatGroupMember.findMany({
          where: { groupId: input.groupId, group: { spaceId: context.actor.spaceId } },
          select: { botId: true },
        });
        await resumeRoutinesAfterRestore(
          deps,
          context.actor.userId,
          members.map((member) => member.botId),
        );
        return { ok: true as const };
      }),
      remove: authed.groups.remove.handler(async ({ context, input }) => {
        const removed = await groupRepos.removeGroup(context.actor, input.groupId);
        try {
          await stopCancelledGroupRuns(deps, context.actor, removed);
        } finally {
          if (removed.memory) {
            await purgeClearedThreadMemory(
              deps,
              context.actor,
              {
                kind: "group",
                threadId: removed.memory.threadId,
                memberBotIds: removed.memory.botIds,
              },
              removed.memory.generation,
            ).catch((error) => getLogger().error("group memory cleanup", error));
          }
          // The group row is already gone, so a retry could no longer find these.
          const cleanup = await Promise.allSettled(
            removed.artifactStorageKeys.map((storageKey) =>
              deps.artifacts.remove(
                storageKey,
                computerContext(
                  context.actor,
                  removed.contextBotId,
                  `group-remove:${input.groupId}`,
                ),
              ),
            ),
          );
          for (const result of cleanup) {
            if (result.status === "rejected")
              getLogger().error("group artifact cleanup", result.reason);
          }
          await forgetPageShareSecrets(deps.secrets, removed.pageShareSecrets);
        }
        return { ok: true as const };
      }),
    },
    botSections: {
      list: authed.botSections.list.handler(async ({ context }) =>
        repos.listBotSections(context.actor),
      ),
      create: authed.botSections.create.handler(async ({ context, input }) =>
        repos.createBotSection(context.actor, input),
      ),
      update: authed.botSections.update.handler(async ({ context, input }) =>
        repos.updateBotSection(context.actor, input),
      ),
      remove: authed.botSections.remove.handler(async ({ context, input }) =>
        repos.deleteBotSection(context.actor, input),
      ),
    },
    agentSecrets: {
      list: authed.agentSecrets.list.handler(async ({ context }) =>
        listAgentSecrets({ prisma: deps.prisma, secrets: deps.secrets }, context.actor),
      ),
      put: authed.agentSecrets.put.handler(async ({ context, input }) =>
        putAgentSecret({ prisma: deps.prisma, secrets: deps.secrets }, context.actor, input),
      ),
      remove: authed.agentSecrets.remove.handler(async ({ context, input }) =>
        deleteAgentSecret({ prisma: deps.prisma, secrets: deps.secrets }, context.actor, input.id),
      ),
    },
    vault: {
      list: authed.vault.list.handler(async ({ context, input }) => {
        const scope = vaultScope(context.actor, input?.scope, input?.everySpace);
        // The providers' items are mirrored as logins before the vault is shown.
        await bestEffort(
          "refresh provider logins",
          refreshProviderLogins(
            { prisma: deps.prisma, secretStore: deps.secrets, events: deps.events },
            scope,
          ),
        );
        const rows = await listVaultItems(deps.prisma, deps.secrets, scope);
        return rows.map(botSecretMetadataDto);
      }),
      bots: authed.vault.bots.handler(async ({ context }) => {
        // Limited to the Spaces the caller belongs to that use their account vault.
        const spaces = await runAsSystem("the bots an account vault item can be limited to", () =>
          accountVaultSpaces(deps.prisma, context.actor.userId),
        );
        return spaces.flatMap((space) =>
          space.bots.map((bot) => ({
            ...bot,
            avatarSet: BotAvatarSetSchema.safeParse(bot.avatarSet).data,
            spaceName: space.name,
          })),
        );
      }),
      put: authed.vault.put.handler(({ context, input }) =>
        saveVaultCredential(deps, vaultScope(context.actor, input.scope, input.everySpace), input),
      ),
      reveal: authed.vault.reveal.handler(async ({ context, input }) => {
        await requireIdentityConfirmation(deps.auth, context);
        // Resolved here, so the event names the vault that was read even when scope is omitted.
        const scope = await settingsTarget(deps.prisma, context.actor, "credentials", input.scope);
        const revealed = await revealBotSecret({
          prisma: deps.prisma,
          secretStore: deps.secrets,
          scope: vaultScope(context.actor, scope),
          name: input.name,
        });
        if (!revealed) throw new ORPCError("NOT_FOUND", { message: "Credential not found" });
        await recordSecurityEvent({
          type: "credential.revealed",
          userId: context.actor.userId,
          spaceId: context.actor.spaceId,
          metadata: {
            procedure: "vault.reveal",
            kind: "vault_credential",
            scope,
            name: input.name,
          },
        });
        return revealed;
      }),
      import: authed.vault.import.handler(({ context, input }) =>
        importVaultLogins(deps, context.actor, input),
      ),
      activity: authed.vault.activity.handler(async ({ context, input }) => {
        const uses = await listVaultItemUses(
          deps.prisma,
          vaultScope(context.actor, input.scope),
          input.name,
        );
        if (!uses) throw new ORPCError("NOT_FOUND", { message: "Credential not found" });
        return uses;
      }),
      remove: authed.vault.remove.handler(async ({ context, input }) => {
        const { removed } = await forgetBotSecret(
          deps.prisma,
          vaultScope(context.actor, input.scope),
          input.name,
        );
        return { ok: true as const, removed };
      }),
    },
    botSecrets: {
      list: authed.botSecrets.list.handler(async ({ context, input }) => {
        await repos.getBot(context.actor, input.botId);
        const rows = await listVaultItems(deps.prisma, deps.secrets, vaultScope(context.actor));
        return rows.map(botSecretMetadataDto);
      }),
      put: authed.botSecrets.put.handler(async ({ context, input }) => {
        await repos.getBot(context.actor, input.botId);
        return saveVaultCredential(deps, vaultScope(context.actor), input);
      }),
      remove: authed.botSecrets.remove.handler(async ({ context, input }) => {
        await repos.getBot(context.actor, input.botId);
        const { removed } = await forgetBotSecret(
          deps.prisma,
          vaultScope(context.actor),
          input.name,
        );
        return { ok: true as const, removed };
      }),
    },
  };
}

function duplicateBotName(name: string) {
  const label = displayName(name, "");
  return label ? `${label.slice(0, 75)} copy` : "";
}
