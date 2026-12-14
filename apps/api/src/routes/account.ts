import {
  changeUserTimezone,
  createReleaseFreshness,
  credentialProviderOriginsFor,
  deviceWorkScope,
  effectiveModelRole,
  isAutoReviewCheckerConfigured,
  nativeCalendarScope,
  PushSessionEndedError,
} from "@autobots/adapters";
import type {
  ActionApprovalRule,
  Actor,
  Me,
  SettingsScope,
  SpaceChangeKind,
} from "@autobots/contracts";
import { parseLabs } from "@autobots/contracts";
import {
  abortableDelay,
  approvalModeFromPreference,
  approvalPreferenceFromMode,
  ClientError,
} from "@autobots/core";
import { urlSite } from "@autobots/core/egress";
import {
  accountPreferencesChangesScope,
  auditLogAccess,
  auditLogScope,
  commitBotUpdate,
  deploymentModelChangesScope,
  findAutoReviewPreference,
  findDefaultVoiceCredential,
  findModelCredential,
  findModelCredentialById,
  isRecordNotFound,
  listApprovalRules,
  listAuditEvents,
  listVoicePreferences,
  lockSpaceSettings,
  newestVoiceCredentialOrder,
  Prisma,
  pageChangesScope,
  readEffectiveApprovalRules,
  removeApprovalRule,
  runAsSystem,
  runAsTenant,
  saveApprovalRule,
  saveAutoReviewPreference,
  selectVoicePreference,
  vaultChangesScope,
  voicePreferenceTarget,
  withTransactionRetry,
} from "@autobots/db";
import { bestEffort, getLogger } from "@autobots/logging";
import { ORPCError } from "@orpc/server";
import { aiConsentStatus, allowAiConsent, declineAiConsent } from "../account/ai-consent.js";
import { requireAdmin } from "../auth/admins.js";
import {
  disconnectVoiceCredential,
  effectiveVoiceStatus,
  loadDefaultVoiceCredential,
  loadVoiceCredential,
  persistVoiceCredential,
  prepareVoice,
  toVoiceCredential,
  toVoiceStatus,
  updateVoiceSpeechModel,
  voiceContext,
  voiceCredentialServer,
  voiceProviderFor,
  withVoiceConnection,
} from "../calls/voice.js";
import { accountVoiceCatalog, voiceCredentialLink } from "../calls/voice-model-connection.js";
import { recordSignInStep } from "../models/model-connect-analytics.js";
import type { RouterDeps } from "../router.js";
import type { RouterContext } from "./context.js";
import { HEARTBEAT, meDto, mergeStreams, withHeartbeats } from "./shared.js";

const ROSTER_CHANGED = Symbol("roster changed");
const ORGANIZATIONS_CHANGED = Symbol("organizations changed");

const SIGNAL_FAILURE_HOLD_MS = 30_000;
const defaultAutoReviewPreference = { enabled: true, skipApprovals: false };

export function accountRoutes(ctx: RouterContext) {
  const { deps, os, authed } = ctx;
  const releaseFreshness = createReleaseFreshness({ revision: deps.env?.gitSha });
  const preferencesChanged = (userId: string) =>
    deps.events.publishSpaceChange?.(accountPreferencesChangesScope(userId), "preferences");

  return {
    releaseFreshness: authed.releaseFreshness.handler(async ({ context }) => {
      await requireAdmin(deps, context.actor.userId);
      return releaseFreshness();
    }),
    aiConsent: {
      status: authed.aiConsent.status.handler(({ context, input }) =>
        aiConsentStatus(deps, context.actor, input),
      ),
      allow: authed.aiConsent.allow.handler(({ context, input }) =>
        allowAiConsent(deps, context.actor, input),
      ),
      decline: authed.aiConsent.decline.handler(({ context, input }) =>
        declineAiConsent(deps, context.actor, input),
      ),
      revoke: authed.aiConsent.revoke.handler(async ({ context, input }) => {
        const where = {
          userId: context.actor.userId,
          spaceId: context.actor.spaceId,
          recipientKey: input.key ?? undefined,
        };
        // Withdrawing starts over: every recipient is asked about again.
        await deps.prisma.$transaction(async (tx) => {
          await tx.aiDataConsent.deleteMany({ where });
          await tx.aiDataDecline.deleteMany({ where });
        });
        return aiConsentStatus(deps, context.actor);
      }),
    },
    analytics: {
      screen: authed.analytics.screen.handler(async ({ context, input }) => {
        deps.analytics?.capture(context.actor.userId, { name: "screen_viewed", ...input });
        return { ok: true as const };
      }),
      modelSignInStep: authed.analytics.modelSignInStep.handler(async ({ context, input }) => {
        const signIn = await bestEffort(
          "model sign-in step",
          deps.oauthLogins.pendingSignIn(input.loginId, context.actor),
        );
        if (signIn) recordSignInStep(deps.analytics, signIn, input.step);
        return { ok: true as const };
      }),
    },
    health: os.health.handler(async () => ({ ok: true as const, version: "0.1.0" })),
    me: authed.me.handler(async ({ context }): Promise<Me> => meDto(deps, context.actor)),
    preferences: {
      update: authed.preferences.update.handler(async ({ context, input }): Promise<Me> => {
        const userId = context.actor.userId;
        const botAvatarSet = input.botAvatarSet;
        // A feature the deployment turns on is not the account's choice, so it is not saved with it.
        const deploymentLabs = deps.env?.deploymentLabs ?? [];
        const labs =
          input.labs === undefined
            ? undefined
            : parseLabs(input.labs).filter((feature) => !deploymentLabs.includes(feature));
        const data = {
          ...(input.locale === undefined ? {} : { locale: input.locale }),
          ...(botAvatarSet === undefined ? {} : { botAvatarSet }),
          ...(labs === undefined ? {} : { labs }),
          ...input.chatPreferences,
        };
        if (input.timezone !== undefined) {
          // The routines that took the account zone keep their local schedule in the new
          // one, and the other fields commit in the same save. The move's row lock still
          // waits for any bot creation holding the user row, so no new bot is missed below.
          await changeUserTimezone(deps, userId, input.timezone, data);
        } else {
          await deps.prisma.user.update({
            where: { id: userId },
            // An avatar style from an older app is accepted and ignored: there is only one.
            data,
          });
        }
        await preferencesChanged(userId);
        if (botAvatarSet !== undefined) {
          // Every bot of this user not pinned to another set follows the new default, in every
          // space they own bots in, announced like any edit so other devices redraw it.
          const bots = await runAsSystem("restyle the user's own bots in all their spaces", () =>
            deps.prisma.bot.findMany({
              where: { userId, avatarSetPinned: false, avatarSet: { not: botAvatarSet } },
              select: { id: true, spaceId: true, thread: { select: { id: true } } },
            }),
          );
          for (const bot of bots) {
            const threadId = bot.thread?.id;
            if (!threadId) continue;
            // A newer save changed the default again: its own pass owns the remaining bots.
            const current = await deps.prisma.user.findUniqueOrThrow({
              where: { id: userId },
              select: { botAvatarSet: true },
            });
            if (current.botAvatarSet !== botAvatarSet) break;
            // The default is saved; a bot that fails here keeps its style until the next save.
            await runAsTenant({ spaceId: bot.spaceId, userId }, () =>
              commitBotUpdate({
                prisma: deps.prisma,
                notify: (thread, seq) => deps.events.notify(thread, seq),
                spaceId: bot.spaceId,
                threadId,
                botId: bot.id,
                emitBotUpdated: true,
                // Pinned since it was listed: leave the owner's choice alone.
                expectedSettings: { avatarSetPinned: false },
                // Re-read under lock inside the transaction: a newer save of the
                // default that lands while this writes owns the bot instead.
                expectedUserAvatarSet: { userId, botAvatarSet },
                data: { avatarSet: botAvatarSet },
              }),
            ).catch((error) => {
              if (!isRecordNotFound(error)) getLogger().error("bot style restyle", error);
            });
          }
        }
        return meDto(deps, context.actor);
      }),
      adoptTimezone: authed.preferences.adoptTimezone.handler(
        async ({ context, input }): Promise<Me> => {
          // Conditional in one statement: a concurrent explicit save always wins.
          const updated = await deps.prisma.user.updateMany({
            where: { id: context.actor.userId, timezone: null },
            data: { timezone: input.timezone },
          });
          if (updated.count > 0) await preferencesChanged(context.actor.userId);
          return meDto(deps, context.actor);
        },
      ),
    },
    // Retain wire compatibility for older clients, but app accounts have no server authority.
    deployment: {
      get: authed.deployment.get.handler(() => {
        throw new ORPCError("FORBIDDEN");
      }),
      update: authed.deployment.update.handler(() => {
        throw new ORPCError("FORBIDDEN");
      }),
    },
    security: {
      events: authed.security.events.handler(() => {
        throw new ORPCError("FORBIDDEN");
      }),
    },
    audit: {
      events: authed.audit.events.handler(async ({ context, input }) => {
        const access = await auditLogAccess(deps.prisma, context.actor);
        if (!access) throw new ORPCError("FORBIDDEN");
        return runAsSystem("read the organization's audit log", () =>
          listAuditEvents(deps.prisma, access.organizationId, auditLogScope(access, input)),
        );
      }),
    },
    updater: {
      status: authed.updater.status.handler(() => {
        throw new ORPCError("FORBIDDEN");
      }),
      check: authed.updater.check.handler(() => {
        throw new ORPCError("FORBIDDEN");
      }),
      apply: authed.updater.apply.handler(() => {
        throw new ORPCError("FORBIDDEN");
      }),
    },
    approvalRules: {
      effective: authed.approvalRules.effective.handler(async ({ context }) => {
        const { target, rules, preference } = await readEffectiveApprovalRules(
          deps.prisma,
          context.actor,
        );
        return {
          target,
          rules: rules.map(approvalRuleDto),
          mode: approvalModeFromPreference(preference ?? defaultAutoReviewPreference),
        };
      }),
      list: authed.approvalRules.list.handler(async ({ context, input }) => {
        const rows = await listApprovalRules(deps.prisma, context.actor, input?.scope);
        return rows.map(approvalRuleDto);
      }),
      set: authed.approvalRules.set.handler(async ({ context, input }) => {
        const { scope, expectedTarget, ...rule } = input;
        const saved = await deps.prisma.$transaction((tx) =>
          saveApprovalRule(tx, context.actor, rule, scope, expectedTarget),
        );
        await preferencesChanged(context.actor.userId);
        return approvalRuleDto(saved);
      }),
      remove: authed.approvalRules.remove.handler(async ({ context, input }) => {
        await deps.prisma.$transaction((tx) =>
          removeApprovalRule(tx, context.actor, input.id, input.scope, input.expectedTarget),
        );
        await preferencesChanged(context.actor.userId);
        return { ok: true as const };
      }),
    },
    // The user's own list for the external-link prompt, kept apart from approval rules: a
    // trusted link site never lets a bot fetch, and a site rule never skips the prompt.
    trustedLinkSites: {
      list: authed.trustedLinkSites.list.handler(async ({ context }) => {
        const rows = await deps.prisma.trustedLinkSite.findMany({
          where: { userId: context.actor.userId },
          orderBy: { site: "asc" },
        });
        return rows.map((row) => row.site);
      }),
      trust: authed.trustedLinkSites.trust.handler(async ({ context, input }) => {
        // The server names the site, so the list only ever holds sites.
        const site = urlSite(input.url);
        if (!site) throw new ORPCError("BAD_REQUEST", { message: "Not a web link." });
        await deps.prisma.trustedLinkSite.createMany({
          data: { userId: context.actor.userId, site },
          skipDuplicates: true,
        });
        return { site };
      }),
      remove: authed.trustedLinkSites.remove.handler(async ({ context, input }) => {
        await deps.prisma.trustedLinkSite.deleteMany({
          where: { userId: context.actor.userId, site: input.site },
        });
        return { ok: true as const };
      }),
    },
    autoReview: {
      get: authed.autoReview.get.handler(async ({ context, input }) => {
        return loadAutoReviewSettings(deps, context.actor, input?.scope);
      }),
      set: authed.autoReview.set.handler(async ({ context, input }) => {
        await deps.prisma.$transaction((tx) =>
          saveAutoReviewPreference(
            tx,
            context.actor,
            input.mode
              ? approvalPreferenceFromMode(input.mode)
              : { enabled: input.enabled, skipApprovals: input.skipApprovals },
            defaultAutoReviewPreference,
            input.scope,
            input.expectedTarget,
          ),
        );
        await preferencesChanged(context.actor.userId);
        return loadAutoReviewSettings(deps, context.actor, input.scope);
      }),
    },
    notifications: {
      subscribe: authed.notifications.subscribe.handler(async function* ({ context }) {
        const {
          followChatAlerts,
          followOrganizationChanges,
          followRosterChanges,
          followSpaceChanges,
        } = deps.events;
        if (!followChatAlerts) throw new ORPCError("NOT_FOUND");
        const { spaceId, userId } = context.actor;
        const rosterChanges = async function* (
          signal: AbortSignal,
        ): AsyncGenerator<typeof ROSTER_CHANGED> {
          if (!followRosterChanges) return;
          // The app re-reads the roster only on these signals, so a failure ends the stream the
          // same way Space changes do below.
          try {
            for await (const _ of followRosterChanges(userId, signal)) yield ROSTER_CHANGED;
          } catch (error) {
            await abortableDelay(SIGNAL_FAILURE_HOLD_MS, signal);
            throw error;
          }
        };
        const spaceChanges = async function* (
          signal: AbortSignal,
          special?:
            | "nativeCalendar"
            | "deviceWork"
            | "pages"
            | "deploymentModel"
            | "preferences"
            | "vault",
        ): AsyncGenerator<{ spaceChange: SpaceChangeKind }> {
          if (!followSpaceChanges) return;
          let scope = spaceId;
          if (special === "nativeCalendar") {
            if (!context.nativeSessionId) return;
            scope = nativeCalendarScope({ spaceId, userId, sessionId: context.nativeSessionId });
          } else if (special === "deviceWork") {
            scope = deviceWorkScope(userId);
          } else if (special === "pages") {
            scope = pageChangesScope(userId);
          } else if (special === "deploymentModel") {
            scope = deploymentModelChangesScope;
          } else if (special === "preferences") {
            scope = accountPreferencesChangesScope(userId);
          } else if (special === "vault") {
            scope = vaultChangesScope(userId);
          }
          // The app re-reads what these cover only on signals, so a failure ends the stream and
          // the app reconnects and re-reads. Alerts keep flowing for a while first, so a lasting
          // failure costs one reconnect every half minute rather than a tight loop.
          try {
            for await (const spaceChange of followSpaceChanges(scope, signal)) {
              if (
                special
                  ? spaceChange === special ||
                    (special === "preferences" && spaceChange === "memory")
                  : spaceChange !== "nativeCalendar" &&
                    spaceChange !== "deviceWork" &&
                    spaceChange !== "pages" &&
                    spaceChange !== "deploymentModel" &&
                    spaceChange !== "preferences" &&
                    spaceChange !== "vault"
              )
                yield { spaceChange };
            }
          } catch (error) {
            await abortableDelay(SIGNAL_FAILURE_HOLD_MS, signal);
            throw error;
          }
        };
        const organizationChanges = async function* (
          signal: AbortSignal,
        ): AsyncGenerator<typeof ORGANIZATIONS_CHANGED> {
          if (!followOrganizationChanges) return;
          try {
            for await (const _ of followOrganizationChanges(userId, signal))
              yield ORGANIZATIONS_CHANGED;
          } catch (error) {
            await abortableDelay(SIGNAL_FAILURE_HOLD_MS, signal);
            throw error;
          }
        };
        const frames = withHeartbeats(context, (signal) =>
          mergeStreams(
            followChatAlerts(userId, spaceId, signal),
            rosterChanges(signal),
            spaceChanges(signal),
            spaceChanges(signal, "nativeCalendar"),
            // Only a paired phone acts on it; it reads its work with its own credential.
            ...(context.nativeSessionId ? [spaceChanges(signal, "deviceWork")] : []),
            spaceChanges(signal, "pages"),
            spaceChanges(signal, "deploymentModel"),
            spaceChanges(signal, "preferences"),
            // Only provider logins change the vault behind the person's back.
            ...(credentialProviderOriginsFor(userId).length ? [spaceChanges(signal, "vault")] : []),
            organizationChanges(signal),
          ),
        );
        for await (const next of frames) {
          if (next === HEARTBEAT) yield { type: "heartbeat" as const };
          else if (next === ROSTER_CHANGED) yield { type: "roster" as const };
          else if (next === ORGANIZATIONS_CHANGED) yield { type: "organizations" as const };
          else if ("spaceChange" in next) yield { type: next.spaceChange };
          else if (next.spaceId === spaceId) yield { type: "alert" as const, alert: next };
        }
      }),
      registerPush: authed.notifications.registerPush.handler(async ({ context, input }) => {
        const sessionId = context.sessionId;
        if (!sessionId) throw new ORPCError("UNAUTHORIZED");
        try {
          await deps.pushTokens.save(
            context.actor.userId,
            input.token,
            sessionId,
            input.presentation,
          );
        } catch (error) {
          if (error instanceof PushSessionEndedError)
            throw new ClientError("UNAUTHORIZED", "Unauthorized");
          throw error;
        }
        return { ok: true as const };
      }),
      unregisterPush: authed.notifications.unregisterPush.handler(async ({ context }) => {
        if (context.sessionId) {
          // Only the calling session's registration: another device of this account,
          // which registered from its own session, keeps its notifications.
          await Promise.all([
            deps.pushTokens.endSession(context.actor.userId, context.sessionId),
            deps.workActivities?.endSession(context.actor.userId, context.sessionId),
          ]);
          return { ok: true as const };
        }
        await deps.pushTokens.remove(context.actor.userId);
        return { ok: true as const };
      }),
      followWorkActivity: authed.notifications.followWorkActivity.handler(
        async ({ context, input }) => {
          // The card ends with the session that registered it.
          if (!context.sessionId) throw new ORPCError("UNAUTHORIZED");
          if (!input.token) return { following: Boolean(deps.workActivities) };
          const following = await deps.workActivities?.register(
            context.actor.userId,
            context.sessionId,
            input.token,
          );
          return { following: following ?? false };
        },
      ),
      registerWorkActivityStarts: authed.notifications.registerWorkActivityStarts.handler(
        async ({ context, input }) => {
          // The phone stops getting cards with the session that registered it.
          if (!context.sessionId) throw new ORPCError("UNAUTHORIZED");
          await deps.workActivities?.registerStarts(
            context.actor.userId,
            context.sessionId,
            input.token,
          );
          return { ok: true as const };
        },
      ),
    },
    voice: {
      catalog: authed.voice.catalog.handler(async ({ context }) =>
        accountVoiceCatalog(deps, context.actor),
      ),
      status: authed.voice.status.handler(async ({ context, input }) => {
        return effectiveVoiceStatus(deps, context.actor, input?.scope);
      }),
      credentials: authed.voice.credentials.handler(async ({ context, input }) => {
        const target = await voicePreferenceTarget(deps.prisma, context.actor, input?.scope);
        const [rows, preferences] = await Promise.all([
          deps.prisma.userVoiceCredential.findMany({
            where: { userId: context.actor.userId },
            orderBy: newestVoiceCredentialOrder,
          }),
          listVoicePreferences(deps.prisma, target),
        ]);
        return Promise.all(
          rows.map(async (row) => {
            const preference = preferences.find((saved) => saved.credentialId === row.id);
            return toVoiceCredential({
              ...row,
              isDefault: preference?.isDefault ?? false,
              voiceId: preference?.voiceId ?? "",
              speechModel: preference?.speechModel ?? "",
              server: await voiceCredentialServer(deps, context.actor, row),
              ...(await voiceCredentialLink(deps, context.actor, row)),
            });
          }),
        );
      }),
      connect: authed.voice.connect.handler(async ({ context, input }) => {
        const credential = await persistVoiceCredential(deps, context.actor, {
          provider: input.provider,
          plaintext: input.apiKey,
          modelCredentialId: input.modelCredentialId,
          voiceId: input.voiceId,
          speechModel: input.speechModel,
          baseUrl: input.baseUrl,
          sttBaseUrl: input.sttBaseUrl,
          sttApiKey: input.sttApiKey,
          ttsModel: input.ttsModel,
          sttModel: input.sttModel,
          transcriptionVocabulary: input.transcriptionVocabulary,
          scope: input.scope,
          signal: context.signal,
        });
        await preferencesChanged(context.actor.userId);
        return credential;
      }),
      disconnect: authed.voice.disconnect.handler(async ({ context, input }) => {
        const result = await disconnectVoiceCredential(deps, context.actor, {
          provider: input.provider,
        });
        await preferencesChanged(context.actor.userId);
        return result;
      }),
      setVoice: authed.voice.setVoice.handler(async ({ context, input }) => {
        const cred = await withTransactionRetry(() =>
          deps.prisma.$transaction(
            async (tx) => {
              await lockSpaceSettings(tx, context.actor);
              const target = await voicePreferenceTarget(tx, context.actor, input.scope);
              const found = input.provider
                ? await tx.userVoiceCredential.findFirst({
                    where: { userId: context.actor.userId, provider: input.provider },
                    orderBy: newestVoiceCredentialOrder,
                  })
                : await findDefaultVoiceCredential(tx, context.actor, target.scope);
              if (!found) {
                throw new ORPCError("BAD_REQUEST", { message: "Connect a voice provider first." });
              }
              // Picking a voice also makes its provider the one speak/transcribe use.
              await selectVoicePreference(tx, target, found.id, input.voiceId);
              return { ...found, voiceId: input.voiceId, isDefault: true };
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          ),
        );
        await preferencesChanged(context.actor.userId);
        return toVoiceStatus(cred);
      }),
      setSpeechModel: authed.voice.setSpeechModel.handler(async ({ context, input }) => {
        const credential = await updateVoiceSpeechModel(deps, context.actor, {
          ...input,
          signal: context.signal,
        });
        await preferencesChanged(context.actor.userId);
        return credential;
      }),
      voices: authed.voice.voices.handler(async ({ context, input }) => {
        // A named provider lists its voices even before the copy has a default voice.
        const row = input.provider
          ? await loadVoiceCredential(
              deps,
              context.actor,
              input.provider,
              input.scope,
              context.signal,
            )
          : await loadDefaultVoiceCredential(deps, context.actor, input.scope, context.signal);
        if (!row) return [];
        const provider = await voiceProviderFor(deps, row.cred.provider);
        return withVoiceConnection(row.cred.provider, row.linked, () =>
          provider.listVoices(row.apiKey, voiceContext(context.actor, context.signal), {
            language: input.language,
            model: row.cred.speechModel || undefined,
          }),
        );
      }),
      models: authed.voice.models.handler(async ({ context, input }) => {
        const row = await loadVoiceCredential(
          deps,
          context.actor,
          input.provider,
          input.scope,
          context.signal,
        );
        if (!row) return [];
        const provider = await voiceProviderFor(deps, row.cred.provider);
        if (!provider.listModels) return [];
        return withVoiceConnection(row.cred.provider, row.linked, () =>
          provider.listModels!(row.apiKey, voiceContext(context.actor, context.signal)),
        );
      }),
      prepare: authed.voice.prepare.handler(async ({ context, input }) =>
        prepareVoice(deps, context.actor, { ...input, signal: context.signal }),
      ),
    },
  };
}

function approvalRuleDto(row: {
  id: string;
  effect: string;
  matchKind: string;
  matchValue: string;
  createdAt: Date;
}): ActionApprovalRule {
  return {
    id: row.id,
    effect: row.effect as ActionApprovalRule["effect"],
    matchKind: row.matchKind as ActionApprovalRule["matchKind"],
    matchValue: row.matchValue,
    createdAt: row.createdAt.toISOString(),
  };
}

async function loadAutoReviewSettings(deps: RouterDeps, actor: Actor, scope?: SettingsScope) {
  const [role, preference] = await Promise.all([
    // The account page judges the account's approval model; a Space, the one that applies there.
    effectiveModelRole(
      deps.prisma,
      actor,
      "approval",
      { env: process.env },
      scope === "account" ? "account" : undefined,
    ),
    findAutoReviewPreference(deps.prisma, actor, scope),
  ]);
  const stored = preference ?? defaultAutoReviewPreference;
  const settings = { ...stored, mode: approvalModeFromPreference(stored) };
  const deploymentChecker = role.primarySource === "deployment" ? role.primary : null;
  const memberChoices = [
    ...(deploymentChecker || !role.primary ? [] : [role.primary]),
    ...role.backups,
  ];
  const environmentAvailable = isAutoReviewCheckerConfigured({
    env: process.env,
    checker: deploymentChecker
      ? { provider: deploymentChecker.provider, model: deploymentChecker.modelId }
      : undefined,
  });
  if (memberChoices.length === 0) {
    // The deployment's checker runs on its own configuration or on the member's key for it.
    const requiredUserProvider =
      environmentAvailable || deploymentChecker?.provider === "scripted"
        ? null
        : deploymentChecker?.provider;
    const credential = requiredUserProvider
      ? await deps.prisma.userModelCredential.findFirst({
          where: { userId: actor.userId, provider: requiredUserProvider },
          select: { id: true },
        })
      : null;
    return { ...settings, checkerAvailable: environmentAvailable || Boolean(credential) };
  }
  const connections = await Promise.all(
    memberChoices.map((choice) =>
      choice.credentialId
        ? findModelCredentialById(deps.prisma, actor, choice.credentialId)
        : findModelCredential(deps.prisma, actor, choice.provider, choice.modelId),
    ),
  );
  const checkerAvailable =
    connections.some(Boolean) || (deploymentChecker !== null && environmentAvailable);
  return { ...settings, checkerAvailable };
}
