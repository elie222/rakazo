import { ORPCError } from "@orpc/server";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import {
  changeUserTimezone,
  createReleaseFreshness,
  credentialProviderOriginsFor,
  deviceWorkScope,
  effectiveModelRole,
  hasHostedModelCredits,
  incomingCallThreadWhere,
  isAutoReviewCheckerConfigured,
  loadUserIncomingCalls,
  mainProviderReviewModel,
  meetingCalendarScope,
  nativeCalendarScope,
  PushSessionEndedError,
  settleCallRequest,
  validateCreditOfferingChoice,
} from "@rakazo/adapters";
import type {
  ActionApprovalRule,
  Actor,
  Me,
  SettingsScope,
  SpaceChangeKind,
} from "@rakazo/contracts";
import { toggleStoredLab } from "@rakazo/contracts";
import {
  abortableDelay,
  approvalModeFromPreference,
  approvalPreferenceFromMode,
  ClientError,
  callRequestClientNonce,
} from "@rakazo/core";
import { urlSite } from "@rakazo/core/egress";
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
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { aiConsentStatus, allowAiConsent, declineAiConsent } from "../account/ai-consent.js";
import { submitFeedback } from "../account/feedback.js";
import {
  createAccessGrant,
  listAccessGrants,
  listCreditCodes,
  revokeAccessGrant,
} from "../auth/access-grants.js";
import { requireAdmin } from "../auth/admins.js";
import type { BillingService } from "../billing/billing.js";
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
  voiceProviderFor,
  withVoiceConnection,
} from "../calls/voice.js";
import { createVoiceCatalogCache } from "../calls/voice-catalog-cache.js";
import { accountVoiceCatalog, voiceCredentialDetails } from "../calls/voice-model-connection.js";
import {
  recordCreditsChoice,
  recordSignInStep,
  startModelConnect,
} from "../models/model-connect-analytics.js";
import type { RouterDeps } from "../router.js";
import { updaterRoutes } from "../updater/updater-routes.js";
import type { RouterContext } from "./context.js";
import { HEARTBEAT, HEARTBEAT_MS, meDto, mergeStreams, withHeartbeats } from "./shared.js";

const ROSTER_CHANGED = Symbol("roster changed");
const ORGANIZATIONS_CHANGED = Symbol("organizations changed");

const SIGNAL_FAILURE_HOLD_MS = 30_000;
const defaultAutoReviewPreference = { enabled: true, skipApprovals: false };

/** Three missed heartbeats, so a desktop app that quit or crashed gets pushes within a minute. */
const DESKTOP_LIVE_MS = 3 * HEARTBEAT_MS;

export function accountRoutes(ctx: RouterContext) {
  const { deps, os, authed } = ctx;
  const releaseFreshness = createReleaseFreshness({ revision: deps.env?.gitSha });
  const voiceCatalogCache = createVoiceCatalogCache();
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
    feedback: {
      submit: authed.feedback.submit.handler(({ context, input }) => {
        if (!deps.billing) {
          throw new ClientError(
            "FORBIDDEN",
            "In-app feedback is only available on hosted deployments.",
          );
        }
        return submitFeedback(deps.prisma, context.actor, input);
      }),
    },
    cloudComputers: {
      size: {
        get: authed.cloudComputers.size.get.handler(
          async ({ context, input }) =>
            (await deps.billing?.computerSizeSetting(context.actor, input.scope)) ?? null,
        ),
        set: authed.cloudComputers.size.set.handler(async ({ context, input }) => {
          const billing = requireBilling(deps);
          await billing.saveComputerSizeSetting(context.actor, input.scope, input.size);
          return { ok: true as const };
        }),
      },
    },
    billing: {
      selectFunding: authed.billing.selectFunding.handler(async ({ context, input }) => {
        const billing = requireBilling(deps);
        const started =
          input.funding === "credits"
            ? await startModelConnect(deps, context.actor, "credits", undefined, {
                surface: input.surface,
                appVersion: input.appVersion,
              })
            : undefined;
        const selected = await billing.selectFunding(
          context.actor,
          input.funding,
          input.client,
          input.interval,
          input.tier,
        );
        if (started) await recordCreditsChoice(deps, context.actor, started);
        return selected;
      }),
      purchaseCredits: authed.billing.purchaseCredits.handler(async ({ context, input }) =>
        requireBilling(deps).purchaseCredits(context.actor, input),
      ),
      setMonthlyCredits: authed.billing.setMonthlyCredits.handler(async ({ context, input }) =>
        requireBilling(deps).setMonthlyCredits(
          context.actor,
          input.amountCents,
          input.expectedAmountCents,
        ),
      ),
      status: authed.billing.status.handler(async ({ context, input }) => {
        const billing = requireBilling(deps);
        // A failed claim fails the request, so the client keeps the code and sends it again.
        if (input?.referralCode) await billing.claimReferral(context.actor, input.referralCode);
        return billing.status(context.actor);
      }),
      computerUsage: authed.billing.computerUsage.handler(async ({ context }) =>
        requireBilling(deps).computerUsage(context.actor),
      ),
      refresh: authed.billing.refresh.handler(async ({ context }) => {
        const billing = requireBilling(deps);
        await billing.syncForActor(context.actor);
        return billing.status(context.actor);
      }),
      checkout: authed.billing.checkout.handler(async ({ context, input }) =>
        requireBilling(deps).checkout(context.actor, input?.client, input?.interval, input?.tier),
      ),
      portal: authed.billing.portal.handler(async ({ context, input }) =>
        requireBilling(deps).portal(context.actor, input?.client),
      ),
      endTrial: authed.billing.endTrial.handler(async ({ context }) => {
        const billing = requireBilling(deps);
        await billing.endTrial(context.actor);
        return billing.status(context.actor);
      }),
      switchToYearly: authed.billing.switchToYearly.handler(async ({ context, input }) => {
        const billing = requireBilling(deps);
        await billing.switchToYearly(context.actor, input?.quote);
        return billing.status(context.actor);
      }),
      changeTier: authed.billing.changeTier.handler(async ({ context, input }) => {
        const billing = requireBilling(deps);
        await billing.changeTier(context.actor, input.tier, input.quote);
        return billing.status(context.actor);
      }),
      renewTrial: authed.billing.renewTrial.handler(async ({ context, input }) => {
        const billing = requireBilling(deps);
        await billing.renewTrial(context.actor, input.tier, input.interval, input.quote);
        return billing.status(context.actor);
      }),
      claimReferral: authed.billing.claimReferral.handler(async ({ context, input }) => {
        await requireBilling(deps).claimReferral(context.actor, input.code);
        return { ok: true as const };
      }),
      redeemCreditCode: authed.billing.redeemCreditCode.handler(async ({ context, input }) => {
        const billing = requireBilling(deps);
        const code = billing.modelCreditsEnabled
          ? deps.env.creditCodes?.get(input.code.toUpperCase())
          : undefined;
        if (!code)
          throw new ClientError("NOT_FOUND", "That code isn't valid", "CREDIT_CODE_INVALID");
        await billing.redeemCreditCode(context.actor, code);
        return { creditCents: code.creditCents };
      }),
    },
    accessGrants: {
      list: authed.accessGrants.list.handler(async ({ context }) => {
        await requireGrantAdmin(deps, context.actor);
        return listAccessGrants(deps.prisma);
      }),
      codes: authed.accessGrants.codes.handler(async ({ context }) => {
        await requireGrantAdmin(deps, context.actor);
        return listCreditCodes(deps.prisma, deps.env.creditCodes, deps.env.webOrigin);
      }),
      create: authed.accessGrants.create.handler(async ({ context, input }) => {
        await requireGrantAdmin(deps, context.actor);
        return createAccessGrant(deps.prisma, context.actor.userId, input);
      }),
      revoke: authed.accessGrants.revoke.handler(async ({ context, input }) => {
        await requireGrantAdmin(deps, context.actor);
        return revokeAccessGrant(deps.prisma, input.id);
      }),
    },
    preferences: {
      update: authed.preferences.update.handler(async ({ context, input }): Promise<Me> => {
        const userId = context.actor.userId;
        const botAvatarSet = input.botAvatarSet;
        // A feature the deployment turns on is not the account's choice, so it is not saved with it.
        const deploymentLabs = deps.env?.deploymentLabs ?? [];
        const computeNextLabs = (currentLabs: readonly string[]) => {
          if (input.labToggle !== undefined) {
            const { feature, enabled } = input.labToggle;
            return toggleStoredLab(
              currentLabs,
              feature,
              enabled && !deploymentLabs.includes(feature),
            );
          }
          return undefined;
        };
        const updatingLabs = input.labToggle !== undefined;
        const baseData = {
          ...(input.locale === undefined ? {} : { locale: input.locale }),
          ...(botAvatarSet === undefined ? {} : { botAvatarSet }),
          ...input.chatPreferences,
        };
        const updateUserLabs = async () => {
          await deps.prisma.$transaction(async (tx) => {
            const [row] = await tx.$queryRaw<Array<{ labs: string[] }>>`
              SELECT "labs" FROM "user" WHERE "id" = ${userId} FOR UPDATE
            `;
            const nextLabs = computeNextLabs(row?.labs ?? []);
            await tx.user.update({
              where: { id: userId },
              // An avatar style from an older app is accepted and ignored: there is only one.
              data: {
                ...(input.timezone === undefined ? baseData : {}),
                ...(nextLabs === undefined ? {} : { labs: nextLabs }),
              },
            });
          });
        };
        if (input.timezone !== undefined) {
          // The routines that took the account zone keep their local schedule in the new
          // one, and the other fields (including labs) commit in the same save. The move's
          // row lock still waits for any bot creation holding the user row, so no new bot is missed below.
          await changeUserTimezone(
            deps,
            userId,
            input.timezone,
            baseData,
            updatingLabs ? computeNextLabs : undefined,
          );
        } else if (updatingLabs) {
          await updateUserLabs();
        } else {
          await deps.prisma.user.update({
            where: { id: userId },
            // An avatar style from an older app is accepted and ignored: there is only one.
            data: baseData,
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
    updater: updaterRoutes(ctx),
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
        // A desktop app on this stream shows the Space's alerts, so it gets no push for them.
        const sessionId = deps.env?.desktopPushEnabled ? context.sessionId : undefined;
        let markedAt = 0;
        let written: Date | undefined;
        const markLive = (live: boolean) => {
          if (!sessionId) return undefined;
          markedAt = Date.now();
          // Clearing names this stream's own mark: after a reload or Space switch, a newer
          // stream of the same session may have written its own since.
          const previous = written;
          written = live ? new Date(markedAt + DESKTOP_LIVE_MS) : undefined;
          return deps.pushTokens
            .markDesktopLive?.(
              userId,
              sessionId,
              written ? { spaceId, until: written } : null,
              written ? undefined : previous,
            )
            .catch((error) => getLogger().warn("desktop live mark failed", { error }));
        };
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
            | "meetingCalendar"
            | "nativeCalendar"
            | "deviceWork"
            | "pages"
            | "deploymentModel"
            | "preferences"
            | "vault",
        ): AsyncGenerator<{ spaceChange: SpaceChangeKind }> {
          if (!followSpaceChanges) return;
          let scope = spaceId;
          if (special === "meetingCalendar") {
            if (!deps.meetingCalendar) return;
            scope = meetingCalendarScope(spaceId, userId);
          } else if (special === "nativeCalendar") {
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
                    (special === "preferences" && spaceChange === "memory") ||
                    (special === "deploymentModel" && spaceChange === "botTemplates")
                  : spaceChange !== "meetingCalendar" &&
                    spaceChange !== "nativeCalendar" &&
                    spaceChange !== "deviceWork" &&
                    spaceChange !== "pages" &&
                    spaceChange !== "deploymentModel" &&
                    spaceChange !== "botTemplates" &&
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
        try {
          await markLive(true);
          const frames = withHeartbeats(context, (signal) =>
            mergeStreams(
              followChatAlerts(userId, spaceId, signal),
              rosterChanges(signal),
              spaceChanges(signal),
              spaceChanges(signal, "meetingCalendar"),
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
            // Renewed by time, not by heartbeat: a busy stream may never reach one.
            if (Date.now() - markedAt >= HEARTBEAT_MS) await markLive(true);
            if (next === HEARTBEAT) yield { type: "heartbeat" as const };
            else if (next === ROSTER_CHANGED) yield { type: "roster" as const };
            else if (next === ORGANIZATIONS_CHANGED) yield { type: "organizations" as const };
            else if ("spaceChange" in next) yield { type: next.spaceChange };
            else if (next.spaceId === spaceId) yield { type: "alert" as const, alert: next };
          }
        } finally {
          await markLive(false);
        }
      }),
      subscribeCalls: authed.notifications.subscribeCalls.handler(async function* ({ context }) {
        const { followIncomingCalls } = deps.events;
        if (!deps.env?.phoneCallsEnabled || !followIncomingCalls) throw new ORPCError("NOT_FOUND");
        const { userId } = context.actor;
        const signals = withHeartbeats(context, (signal) => followIncomingCalls(userId, signal));
        for await (const next of signals) {
          yield next === HEARTBEAT
            ? { type: "heartbeat" as const }
            : {
                type: "incoming.calls" as const,
                payload: { calls: await loadUserIncomingCalls(deps.prisma, userId) },
              };
        }
      }),
      declineIncomingCall: authed.notifications.declineIncomingCall.handler(
        async ({ context, input }) => {
          if (!deps.env?.phoneCallsEnabled) throw new ORPCError("NOT_FOUND");
          // A locked device has only the call id, and may be viewing a different Space.
          const settled = await runAsSystem(
            "decline the signed-in call owner's incoming call",
            async () => {
              const message = await deps.prisma.message.findFirst({
                where: {
                  clientNonce: callRequestClientNonce(input.callId),
                  role: "bot",
                  thread: incomingCallThreadWhere(context.actor.userId),
                },
                select: { threadId: true },
              });
              if (!message) throw new ORPCError("NOT_FOUND");
              return settleCallRequest(deps, {
                threadId: message.threadId,
                userId: context.actor.userId,
                callId: input.callId,
                from: ["ringing"],
                status: "declined",
              });
            },
          );
          if (settled?.status !== "declined") throw new ORPCError("CONFLICT");
          return { ok: true as const };
        },
      ),
      registerCallPush: authed.notifications.registerCallPush.handler(
        async ({ context, input }) => {
          if (!context.sessionId) throw new ORPCError("UNAUTHORIZED");
          try {
            await deps.pushTokens.saveDevice?.(context.actor.userId, input, context.sessionId);
          } catch (error) {
            if (error instanceof PushSessionEndedError)
              throw new ClientError("UNAUTHORIZED", "Unauthorized");
            throw error;
          }
          return { ok: true as const };
        },
      ),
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
      registerDesktopPush: authed.notifications.registerDesktopPush.handler(
        async ({ context, input }) => {
          if (!deps.env?.desktopPushEnabled || !deps.pushTokens.saveDesktop)
            throw new ORPCError("NOT_FOUND");
          if (!context.sessionId) throw new ORPCError("UNAUTHORIZED");
          // A registration that lost a race with sign-out answers as signed out.
          const saved = await deps.pushTokens.saveDesktop(
            context.actor.userId,
            input.token,
            context.sessionId,
          );
          if (!saved) throw new ORPCError("UNAUTHORIZED");
          return { ok: true as const };
        },
      ),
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
        const byCredential = new Map(preferences.map((saved) => [saved.credentialId, saved]));
        const details = await voiceCredentialDetails(deps, context.actor, rows);
        return rows.map((row, index) => {
          const preference = byCredential.get(row.id);
          return toVoiceCredential({
            ...row,
            isDefault: preference?.isDefault ?? false,
            voiceId: preference?.voiceId ?? "",
            speechModel: preference?.speechModel ?? "",
            ...details[index],
          });
        });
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
        voiceCatalogCache.clear();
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
        const language = input.language?.trim().toLowerCase() || undefined;
        return withVoiceConnection(row.cred.provider, row.linked, () =>
          voiceCatalogCache.get(
            ["voices", row.cred.provider, row.apiKey, row.cred.speechModel ?? "", language],
            () =>
              provider.listVoices(
                row.apiKey,
                voiceContext(context.actor, AbortSignal.timeout(20_000)),
                {
                  language: input.language,
                  model: row.cred.speechModel || undefined,
                },
              ),
          ),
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
          voiceCatalogCache.get(["models", row.cred.provider, row.apiKey], () =>
            provider.listModels!(
              row.apiKey,
              voiceContext(context.actor, AbortSignal.timeout(20_000)),
            ),
          ),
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
      { env: process.env, includedApproval: deps.billing?.modelCreditsEnabled === true },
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
  // Without a member's own reviewer, runs check with the small model of their main provider.
  const mainProviderReviewerAvailable = async () =>
    role.primarySource !== "member" &&
    Boolean(
      await mainProviderReviewModel(
        { prisma: deps.prisma, secretStore: deps.secrets },
        actor,
        scope === "account" ? "account" : undefined,
      ).catch((error: unknown) => {
        if (error instanceof SecretStoreUnavailableError) return null;
        throw error;
      }),
    );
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
    return {
      ...settings,
      checkerAvailable:
        environmentAvailable || Boolean(credential) || (await mainProviderReviewerAvailable()),
    };
  }
  const connections = await Promise.all(
    memberChoices.map((choice) =>
      choice.credentialId
        ? findModelCredentialById(deps.prisma, actor, choice.credentialId)
        : findModelCredential(deps.prisma, actor, choice.provider, choice.modelId),
    ),
  );
  const checkerAvailable =
    connections.some(Boolean) ||
    (
      await Promise.all(
        memberChoices.map((choice) =>
          choice.creditOfferingId
            ? validateCreditOfferingChoice(
                deps.prisma,
                deps.secrets,
                actor,
                choice.provider,
                choice.modelId,
                choice.creditOfferingId,
              )
            : false,
        ),
      )
    ).some(Boolean) ||
    (deploymentChecker !== null && environmentAvailable) ||
    (
      await Promise.all(
        [...new Set(memberChoices.map((choice) => choice.provider))].map((provider) =>
          hasHostedModelCredits(deps.prisma, actor, provider),
        ),
      )
    ).some(Boolean) ||
    (await mainProviderReviewerAvailable());
  return { ...settings, checkerAvailable };
}

function requireBilling(deps: RouterDeps): BillingService {
  if (!deps.billing) throw new ORPCError("NOT_FOUND", { message: "Billing is not enabled" });
  return deps.billing;
}

async function requireGrantAdmin(deps: RouterDeps, actor: Actor) {
  await requireAdmin(deps, actor.userId);
  if (!deps.billing?.modelCreditsEnabled)
    throw new ORPCError("NOT_FOUND", { message: "Model credits are not enabled" });
}
