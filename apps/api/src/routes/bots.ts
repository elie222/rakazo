import { ORPCError } from "@orpc/server";
import {
  accountVaultSpaces,
  archiveBot,
  assertInboundBotModel,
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
  releaseCalendarAutoJoin,
  resumeQuotaWait,
  revealBotSecret,
  SpaceVaultNotInUseError,
  stopCancelledGroupRuns,
  storeBotSecret,
  storeBotWebhookKey,
  switchBotComputer,
  VaultFullError,
  VaultItemRefusedError,
  VaultRetryError,
} from "@rakazo/adapters";
import type {
  Actor,
  BotSecretMetadata,
  SettingsScope,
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
  assertCanChangeBot,
  botProfileLabelsChanged,
  commitBotUpdate,
  conversationModeOf,
  deploymentModelChangesScope,
  distributeBot,
  getBotAccess,
  IsolationError,
  isRecordNotFound,
  recordAuditEvent,
  recordSecurityEvent,
  runAsSystem,
  setBotAccess,
  settingsTarget,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { requireIdentityConfirmation } from "../auth/identity-confirmation.js";
import type { AgentImportServices } from "../bots/agent-import.js";
import {
  agentImportSetupState,
  createImportedBot,
  createImportedBots,
  previewAgentImport,
} from "../bots/agent-import.js";
import { createImportedGroups } from "../bots/agent-import-groups.js";
import { deleteAgentSecret, listAgentSecrets, putAgentSecret } from "../bots/agent-secrets.js";
import { enqueueBotIntroRun } from "../bots/bot-intro.js";
import { validateBotModelUpdate } from "../bots/bot-model-update.js";
import { loadBotForRemoval, memberComputersOnModeSwitch } from "../bots/bot-removal.js";
import { anySharedAsTemplate } from "../bots/bot-template-shares.js";
import {
  botEmailAddress,
  botEmailAddresses,
  claimBotEmailAddress,
} from "../email/bot-email-address.js";
import type { RouterDeps } from "../router.js";
import { restoreBotAndRoutines, resumeRoutinesAfterRestore } from "../routines/routine-resume.js";
import { changedBotSettings } from "../telemetry/bot-setting-analytics.js";
import { purgeClearedThreadMemory } from "../threads/thread-memory.js";
import { loadMessagePage } from "../threads/thread-message-pages.js";
import { botDetailsRoutes } from "./bot-details.js";
import { botTemplateRoutes } from "./bot-templates.js";
import type { RouterContext } from "./context.js";
import { computerContext, THREAD_MESSAGE_PAGE_SIZE } from "./shared.js";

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

export { enqueueBotIntroRun } from "../bots/bot-intro.js";

export function botsRoutes(ctx: RouterContext) {
  const { deps, repos, botModelValidation, removeBot, agentImportServices, groupRepos, authed } =
    ctx;
  // Archiving, restoring or deleting a shared bot hides, brings back or removes its listing in
  // Bot templates for everyone on this server, so open lists read again.
  const templateListingChanged = async (shared: boolean) => {
    if (shared) await deps.events.publishSpaceChange?.(deploymentModelChangesScope, "botTemplates");
  };
  return {
    bots: {
      list: authed.bots.list.handler(async ({ context }) => repos.listBots(context.actor)),
      listArchived: authed.bots.listArchived.handler(async ({ context }) =>
        repos.listBots(context.actor, { archived: true }),
      ),
      ...botDetailsRoutes(ctx),
      create: authed.bots.create.handler(async ({ context, input }) => {
        // Older apps always send Original, which would pin every new bot to it.
        const { avatarSet: _ignored, ...request } = input;
        const bot = await repos.createBot(context.actor, request);
        deps.analytics?.capture(context.actor.userId, { name: "bot_created", origin: "custom" });
        await enqueueBotIntroRun(deps, context.actor, bot).catch((error) => {
          getLogger().error("bot intro run enqueue", error);
        });
        return bot;
      }),
      importPreview: authed.bots.importPreview.handler(async ({ context, input }) =>
        previewAgentImport(agentImportServices as AgentImportServices, context.actor, input),
      ),
      // An imported bot starts inert: no intro run, paused routines, unapproved servers.
      importCreate: authed.bots.importCreate.handler(async ({ context, input }) => {
        const result = await createImportedBot(
          agentImportServices,
          context.actor,
          input,
          context.signal,
        );
        deps.analytics?.capture(context.actor.userId, { name: "bot_created", origin: "import" });
        return result;
      }),
      importMany: authed.bots.importMany.handler(async ({ context, input }) => {
        const result = await createImportedBots(
          agentImportServices,
          context.actor,
          input,
          context.signal,
        );
        for (const item of result) {
          if ("bot" in item) {
            deps.analytics?.capture(context.actor.userId, {
              name: "bot_created",
              origin: "import",
            });
          }
        }
        return result;
      }),
      importGroups: authed.bots.importGroups.handler(async ({ context, input }) =>
        createImportedGroups(
          agentImportServices as AgentImportServices,
          context.actor,
          input,
          context.signal,
        ),
      ),
      importSetupState: authed.bots.importSetupState.handler(async ({ context, input }) =>
        agentImportSetupState(agentImportServices as AgentImportServices, context.actor, input),
      ),
      ...botTemplateRoutes(ctx),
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
          conversationMode: conversationModeOf(source),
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
        deps.analytics?.capture(context.actor.userId, { name: "bot_created", origin: "duplicate" });
        return duplicate;
      }),
      reorder: authed.bots.reorder.handler(async ({ context, input }) => {
        await repos.reorderBots(context.actor, input.botIds, input.expectedBotIds);
        return { ok: true as const };
      }),
      update: authed.bots.update.handler(async ({ context, input }) => {
        const existing = await repos.getBot(context.actor, input.botId);
        const modeChange =
          input.conversationMode !== undefined &&
          input.conversationMode !== conversationModeOf(existing);
        await assertCanChangeBot(deps.prisma, context.actor, existing, { modeChange });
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
        const { modelPatch, thinkingLevel, validatedCli } = await validateBotModelUpdate(
          deps.prisma,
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
        const expectedModel =
          modelPatch || thinkingLevel !== undefined
            ? {
                modelProvider: existing.modelProvider,
                modelId: existing.modelId,
                modelCredentialId: existing.modelCredentialId ?? null,
                thinkingLevel: existing.thinkingLevel,
              }
            : undefined;
        const updated = await commitBotUpdate({
          validatedCli,
          checkInboundModel: assertInboundBotModel,
          onModeSwitch: memberComputersOnModeSwitch(deps, context.actor, input),
          actor: context.actor,
          prisma: deps.prisma,
          notify: (threadId, seq) => deps.events.notify(threadId, seq),
          spaceId: context.actor.spaceId,
          threadId: existing.thread.id,
          botId: input.botId,
          emitBotUpdated:
            botProfileLabelsChanged({ ...input, avatarSet }) ||
            input.expectedSettings !== undefined ||
            input.dailyCheckIns !== undefined ||
            input.speakInInternalMeetings !== undefined ||
            input.speakInExternalMeetings !== undefined ||
            input.replyMode !== undefined ||
            modeChange,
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
          data: {
            name: input.name,
            description: input.description,
            instructions: input.instructions,
            notifyOnFinish: input.notifyOnFinish,
            color: input.color,
            avatarSet,
            avatarSetPinned: owner && avatarSet !== resolveBotAvatarSet(owner.botAvatarSet),
            pinned: input.pinned,
            memoryScope: input.memoryScope,
            sectionId: input.sectionId,
            voiceId: input.voiceId,
            autoSpeak: input.autoSpeak,
            speakInInternalMeetings: input.speakInInternalMeetings,
            speakInExternalMeetings: input.speakInExternalMeetings,
            ...modelPatch,
            thinkingLevel,
            ...(input.teamChatAmbientEnabled !== undefined
              ? { teamChatAmbientEnabled: input.teamChatAmbientEnabled }
              : {}),
            ...(input.teamChatRules !== undefined ? { teamChatRules: input.teamChatRules } : {}),
            ...(input.crossSpaceCommunication !== undefined
              ? { crossSpaceCommunication: input.crossSpaceCommunication }
              : {}),
            ...(input.dailyCheckIns !== undefined ? { dailyCheckIns: input.dailyCheckIns } : {}),
            ...(input.fleetManagement !== undefined
              ? { fleetManagement: input.fleetManagement }
              : {}),
            ...(input.replyMode !== undefined ? { replyMode: input.replyMode } : {}),
            ...(modeChange ? { conversationMode: input.conversationMode } : {}),
            ...(input.disabledBuiltinTools !== undefined
              ? { disabledBuiltinTools: input.disabledBuiltinTools }
              : {}),
          },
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
        if (modelPatch) await resumeQuotaWait(deps, context.actor, input.botId);
        for (const setting of changedBotSettings(existing, input)) {
          deps.analytics?.capture(context.actor.userId, { name: "bot_setting_changed", setting });
        }
        return repos.getBotView(context.actor, input.botId);
      }),
      getAccess: authed.bots.getAccess.handler(({ context, input }) =>
        getBotAccess(deps.prisma, context.actor, input.botId),
      ),
      distribute: authed.bots.distribute.handler(async ({ context, input }) => {
        const access = await distributeBot(deps.prisma, context.actor, input);
        await recordAuditEvent({
          action: "space.member.added",
          actor: { type: "user", id: context.actor.userId },
          spaceId: context.actor.spaceId,
          target: { type: "user", id: input.userId },
        });
        return access;
      }),
      setAccess: authed.bots.setAccess.handler(({ context, input }) =>
        setBotAccess(deps.prisma, context.actor, input, (tx, retained) =>
          releaseCalendarAutoJoin(tx, input.botId, deps, retained),
        ),
      ),
      restoreInstructions: authed.bots.restoreInstructions.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        await assertCanChangeBot(deps.prisma, context.actor, bot);
        if (!bot.thread) throw new IsolationError();
        await commitBotUpdate({
          actor: context.actor,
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
        if (switched) {
          await deps.events.publishSpaceChange?.(context.actor.spaceId, "browserRouting");
          deps.analytics?.capture(context.actor.userId, {
            name: "bot_setting_changed",
            setting: "computer",
          });
        }
        return bot;
      }),
      archive: authed.bots.archive.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId, { includeArchived: true });
        await assertCanChangeBot(deps.prisma, context.actor, bot, { manageAccess: true });
        await archiveBot(
          {
            meetingCalendar: deps.meetingCalendar,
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
          { actor: context.actor },
        );
        await templateListingChanged(await anySharedAsTemplate(deps.prisma, [bot.id]));
        deps.analytics?.capture(context.actor.userId, { name: "bot_archived" });
        return { ok: true as const };
      }),
      restore: authed.bots.restore.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId, { includeArchived: true });
        await assertCanChangeBot(deps.prisma, context.actor, bot, { manageAccess: true });
        await restoreBotAndRoutines(deps, context.actor, bot);
        await templateListingChanged(await anySharedAsTemplate(deps.prisma, [bot.id]));
        return { ok: true as const };
      }),
      remove: authed.bots.remove.handler(async ({ context, input }) => {
        // Read first: the bot's requests are deleted with it.
        const shared = await anySharedAsTemplate(deps.prisma, [input.botId]);
        const result = await removeBot(context.actor, input.botId, {
          deleteMemories: input.deleteMemories,
        });
        await templateListingChanged(shared);
        deps.analytics?.capture(context.actor.userId, { name: "bot_deleted" });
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
        const botIds = members.map((member) => member.botId);
        await resumeRoutinesAfterRestore(deps, context.actor.userId, botIds);
        await templateListingChanged(await anySharedAsTemplate(deps.prisma, botIds));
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
        const bot = await repos.getBot(context.actor, input.botId);
        await assertCanChangeBot(deps.prisma, context.actor, bot);
        return saveVaultCredential(deps, vaultScope(context.actor), input);
      }),
      remove: authed.botSecrets.remove.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        await assertCanChangeBot(deps.prisma, context.actor, bot);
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
