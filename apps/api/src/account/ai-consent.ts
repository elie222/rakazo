import { createHash } from "node:crypto";
import {
  aiRecipient,
  cloudAgentsEnabled,
  cloudAgentsForActor,
  findEffectiveMemoryProvider,
  imageConnectionProvider,
  modelAiRecipient,
  resolveMemberMainModel,
  selectConfiguredModel,
} from "@rakazo/adapters";
import type {
  Actor,
  AiConsentQuery,
  AiConsentStatus,
  AiRecipient,
  SettingsScope,
} from "@rakazo/contracts";
import { AI_DISCLOSURE_VERSION, AI_PRIVACY_URL } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import {
  findDefaultVoiceCredential,
  findModelCredential,
  findModelCredentialById,
  listModelRoleChoices,
  listVoicePreferences,
  modelRoleTarget,
  voicePreferenceTarget,
} from "@rakazo/db";
import { includedVoice, voiceCredentialServer } from "../calls/voice.js";
import { getPageRevisionRecipient } from "../content/page-revisions.js";
import type { RouterDeps } from "../router.js";
import { deploymentModelAccess } from "../routes/shared.js";
import { resolveThreadTarget } from "../threads/thread-target.js";
import { deploymentVoiceRecipients } from "../voice/deployment-consent.js";

type SelectedModel = ReturnType<typeof selectConfiguredModel>;

export async function aiConsentStatus(
  deps: RouterDeps,
  actor: Actor,
  query: AiConsentQuery = {},
): Promise<AiConsentStatus> {
  if (query.pageId) {
    const recipient = await getPageRevisionRecipient(deps, actor, query.pageId);
    const allowed =
      recipient &&
      (await deps.prisma.aiDataConsent.findFirst({
        where: {
          userId: actor.userId,
          spaceId: actor.spaceId,
          recipientKey: recipient.key,
          version: AI_DISCLOSURE_VERSION,
        },
        select: { recipientKey: true },
      }));
    return {
      scope: consentScope(actor, query.pageId),
      version: AI_DISCLOSURE_VERSION,
      privacyUrl: deps.env.privacyPolicyUrl ?? AI_PRIVACY_URL,
      recipients: recipient ? [{ ...recipient, allowed: Boolean(allowed) }] : [],
    };
  }
  const uses = query.uses ?? ["model", "memory", "voice"];
  const transcribeOnly = query.voiceOperation === "transcribe";
  const synthesizeOnly = query.voiceOperation === "synthesize";
  const modelsEnabled = uses.includes("model") && deps.env.agentRuntime !== "scripted";
  const target =
    query.botId || query.groupId ? await resolveThreadTarget(deps.prisma, actor, query) : null;
  const botIds = target
    ? target.kind === "group"
      ? target.memberBotIds
      : [target.botId]
    : undefined;
  const [
    preferences,
    roleChoices,
    main,
    bots,
    routines,
    voices,
    memory,
    settings,
    consents,
    declines,
  ] = await Promise.all([
    modelsEnabled
      ? deps.prisma.userModelPreference.findMany({
          where: { userId: actor.userId },
          include: { credential: true },
        })
      : [],
    modelsEnabled
      ? modelRoleTarget(deps.prisma, actor).then((roles) =>
          listModelRoleChoices(deps.prisma, roles),
        )
      : [],
    modelsEnabled
      ? resolveMemberMainModel({ prisma: deps.prisma, secretStore: deps.secrets }, actor)
      : null,
    modelsEnabled
      ? // Any bot in the space runs on this member's credentials when they message it.
        deps.prisma.bot.findMany({
          where: {
            spaceId: actor.spaceId,
            archivedAt: null,
            ...(botIds ? { id: { in: botIds } } : {}),
          },
          select: {
            modelProvider: true,
            modelId: true,
            modelCredentialId: true,
            thinkingLevel: true,
          },
        })
      : [],
    // An active routine with its own model is another recipient for this bot.
    // A paused routine is included only when this check is for that routine,
    // so it does not block an ordinary chat message.
    modelsEnabled
      ? deps.prisma.routine.findMany({
          where: {
            userId: actor.userId,
            spaceId: actor.spaceId,
            modelProvider: { not: null },
            modelId: { not: null },
            bot: { archivedAt: null },
            ...(botIds ? { botId: { in: botIds } } : {}),
            OR: query.routineId ? [{ active: true }, { id: query.routineId }] : [{ active: true }],
          },
          select: { modelProvider: true, modelId: true, thinkingLevel: true },
        })
      : [],
    uses.includes("voice")
      ? query.uses || query.voiceOperation
        ? findDefaultVoiceCredential(deps.prisma, actor, query.settingsScope).then((credential) =>
            credential ? [{ credential, isDefault: true }] : [],
          )
        : voicePreferenceTarget(deps.prisma, actor, query.settingsScope).then((target) =>
            listVoicePreferences(deps.prisma, target),
          )
      : [],
    uses.includes("memory")
      ? findEffectiveMemoryProvider(deps.prisma, deps.secrets, actor.spaceId)
      : null,
    modelsEnabled ? deps.prisma.deploymentSettings.findUnique({ where: { id: "default" } }) : null,
    deps.prisma.aiDataConsent.findMany({
      where: { userId: actor.userId, spaceId: actor.spaceId, version: AI_DISCLOSURE_VERSION },
    }),
    deps.prisma.aiDataDecline.findMany({
      where: { userId: actor.userId, spaceId: actor.spaceId, version: AI_DISCLOSURE_VERSION },
    }),
  ]);
  const allowed = new Set(consents.map((row) => row.recipientKey));
  const declined = new Set(declines.map((row) => row.recipientKey));
  const recipients = new Map<string, AiRecipient>();
  const add = (recipient: ReturnType<typeof aiRecipient>, optional = false) => {
    if (!recipient) return;
    // A recipient the request needs anywhere is needed, whatever else can also use it.
    const existing = recipients.get(recipient.key);
    const required = !optional || (existing !== undefined && !existing.optional);
    recipients.set(recipient.key, {
      ...recipient,
      allowed: allowed.has(recipient.key),
      ...(required ? {} : { optional: true, declined: declined.has(recipient.key) }),
    });
  };
  if (modelsEnabled) {
    // Only consider the deployment's default model when this account can actually run on it;
    // a BYOK user with no model connected must not be asked to consent to an unavailable default.
    const deploymentAccess = await deploymentModelAccess(deps, actor, settings);
    const deployment =
      deploymentAccess.hasDeployment && deps.env.deploymentModelConfigured
        ? { provider: deps.env.defaultProvider, model: deps.env.defaultModel }
        : null;
    const selected: Array<SelectedModel & { optional?: boolean }> = await Promise.all(
      (target ? [...bots, ...routines] : [null, ...bots, ...routines]).map(async (override) => {
        const pinnedId =
          override && "modelCredentialId" in override ? override.modelCredentialId : null;
        const pinned =
          typeof pinnedId === "string"
            ? await findModelCredentialById(
                deps.prisma,
                actor,
                pinnedId,
                override?.modelProvider ?? undefined,
              )
            : null;
        const overrideCredential =
          pinned ??
          (override?.modelProvider && override.modelId
            ? await findModelCredential(
                deps.prisma,
                actor,
                override.modelProvider,
                override.modelId,
              )
            : null);
        return selectConfiguredModel({
          override,
          overrideCredential,
          main,
          hostedProvider:
            deploymentAccess.creditsAvailable && deps.billing?.modelCreditsEnabled
              ? deps.env.defaultProvider
              : undefined,
          defaults: deploymentAccess.hasDeployment
            ? { settings, deployment }
            : { settings: null, deployment: null, env: {} },
        });
      }),
    );
    // Connected models remain reachable by helpers during a targeted bot run.
    for (const preference of preferences)
      selected.push({
        provider: preference.credential.provider,
        id: preference.modelId ?? "",
        credential: {
          ...preference.credential,
          defaultModel: preference.modelId,
          thinkingLevel: preference.thinkingLevel,
        },
        thinkingLevel: null,
        optional: true,
      });
    // Every purpose's models, fallbacks included, can receive a run's content.
    const roleModels = await Promise.all(
      roleChoices.map(async (choice) => {
        const credential = choice.credentialId
          ? await findModelCredentialById(deps.prisma, actor, choice.credentialId)
          : await findModelCredential(deps.prisma, actor, choice.provider, choice.modelId);
        return credential
          ? {
              provider: choice.provider,
              id: choice.modelId,
              credential,
              thinkingLevel: null,
              optional: choice.role === "main" && choice.position > 0,
            }
          : null;
      }),
    );
    selected.push(...roleModels.filter((model) => model !== null));
    // Pictures a bot edits go to the image connection's service, which no chat purpose names.
    const imageProvider = await imageConnectionProvider(deps.prisma, actor);
    if (imageProvider) add(aiRecipient({ provider: imageProvider, use: "model" }), true);
    if (deps.env.teamChatJudgeProvider && deps.env.teamChatJudgeModel) {
      selected.push({
        provider: deps.env.teamChatJudgeProvider,
        id: deps.env.teamChatJudgeModel,
        credential: await findModelCredential(
          deps.prisma,
          actor,
          deps.env.teamChatJudgeProvider,
          deps.env.teamChatJudgeModel,
        ),
        thinkingLevel: null,
      });
    }
    const models = new Map<string, SelectedModel & { provider: string; optional?: boolean }>();
    for (const model of selected) {
      if (!model.provider) continue;
      const key = JSON.stringify([
        model.provider,
        model.id,
        model.credential?.secretId,
        model.connectionId,
      ]);
      const optional = Boolean(model.optional && (models.get(key)?.optional ?? true));
      models.set(key, { ...model, provider: model.provider, optional });
    }
    for (const model of models.values()) {
      add(
        await modelAiRecipient({ prisma: deps.prisma, secretStore: deps.secrets }, actor, model),
        model.optional,
      );
    }
  }
  if (uses.includes("voice") && !voices.some((voice) => voice.isDefault)) {
    const included = await includedVoice(deps, actor, query.settingsScope);
    if (included) {
      for (const recipient of deploymentVoiceRecipients(included.deployment, {
        synthesize: included.synthesize && !transcribeOnly,
        transcribe: included.transcribe && !synthesizeOnly,
      }))
        add(recipient);
      if (
        included.synthesize &&
        included.transcribe &&
        (!query.uses || query.liveVoice) &&
        !query.voiceOperation
      ) {
        for (const backup of included.deployment.liveFallbacks ?? []) {
          add(aiRecipient({ provider: backup.provider, use: "voice" }), true);
        }
      }
    }
  }
  for (const voice of voices) {
    // A self-hosted server is disclosed by its own origin, like a custom model endpoint.
    const server = await voiceCredentialServer(deps, actor, voice.credential);
    const baseUrl = transcribeOnly ? server?.sttEndpoint || server?.endpoint : server?.endpoint;
    add(
      aiRecipient({
        provider: voice.credential.provider,
        use: "voice",
        baseUrl,
      }),
    );
    if (!query.voiceOperation && server?.sttEndpoint) {
      add(
        aiRecipient({
          provider: voice.credential.provider,
          use: "voice",
          baseUrl: server.sttEndpoint,
        }),
      );
    }
  }
  if (memory)
    add(
      aiRecipient({
        provider: memory.provider,
        use: "memory",
        baseUrl: memory.settings.baseUrl,
      }),
    );
  // Existing agents can send follow-ups to any authorized environment, even when
  // another connection handles new launches. The deployment is also a fallback.
  const owner = { spaceId: actor.spaceId, userId: actor.userId };
  const cloudAgents = !uses.includes("model")
    ? []
    : botIds
      ? [
          ...(
            await Promise.all(
              botIds.map((botId) =>
                cloudAgentsForActor(
                  { userCloudAgents: deps.userCloudAgents },
                  { ...owner, botIds: [botId] },
                ),
              ),
            )
          ).flat(),
          cloudAgentsEnabled(deps.cloudAgent, actor.spaceId) ? deps.cloudAgent : null,
        ]
      : await cloudAgentsForActor(deps, owner);
  for (const cloudAgent of cloudAgents) {
    if (!cloudAgent || cloudAgent.provider.describe().capabilities.offline) continue;
    add(
      aiRecipient({
        provider: cloudAgent.provider.describe().id,
        use: "model",
        baseUrl: cloudAgent.baseUrl,
      }),
    );
  }
  return {
    scope: consentScope(actor),
    version: AI_DISCLOSURE_VERSION,
    privacyUrl: deps.env.privacyPolicyUrl ?? AI_PRIVACY_URL,
    recipients: [...recipients.values()],
  };
}

function consentScope(actor: Actor, pageId?: string) {
  return createHash("sha256")
    .update(JSON.stringify([actor.userId, actor.spaceId, ...(pageId ? [pageId] : [])]))
    .digest("hex");
}

export async function allowAiConsent(
  deps: RouterDeps,
  actor: Actor,
  input: {
    scope: string;
    version: string;
    keys: string[];
    settingsScope?: SettingsScope;
    pageId?: string;
    routineId?: string;
  },
) {
  // Checked against the same settings copy the member reviewed.
  const current = await aiConsentStatus(deps, actor, {
    settingsScope: input.settingsScope,
    pageId: input.pageId,
    routineId: input.routineId,
  });
  const known = new Set(current.recipients.map((recipient) => recipient.key));
  if (
    input.scope !== current.scope ||
    input.version !== current.version ||
    input.keys.some((key) => !known.has(key))
  ) {
    throw new ClientError("CONFLICT", "AI data sharing changed. Review it again.");
  }
  // Interactive rather than a batch: a batch cannot carry the request's database context.
  await deps.prisma.$transaction(async (tx) => {
    await tx.aiDataDecline.deleteMany({
      where: { userId: actor.userId, spaceId: actor.spaceId, recipientKey: { in: input.keys } },
    });
    for (const recipientKey of input.keys)
      await tx.aiDataConsent.upsert({
        where: {
          userId_spaceId_recipientKey: {
            userId: actor.userId,
            spaceId: actor.spaceId,
            recipientKey,
          },
        },
        create: {
          userId: actor.userId,
          spaceId: actor.spaceId,
          recipientKey,
          version: current.version,
        },
        update: { version: current.version, grantedAt: new Date() },
      });
  });
  return {
    ...current,
    recipients: current.recipients.map((recipient) =>
      input.keys.includes(recipient.key) ? { ...recipient, allowed: true } : recipient,
    ),
  };
}

/** "Not now" for recipients only helpers and backup models use, so they skip them here. */
export async function declineAiConsent(
  deps: RouterDeps,
  actor: Actor,
  input: {
    scope: string;
    version: string;
    keys: string[];
    botId?: string;
    groupId?: string;
    routineId?: string;
  },
) {
  const { botId, groupId, routineId } = input;
  const current = await aiConsentStatus(deps, actor, { botId, groupId, routineId });
  const optional = new Set(
    current.recipients.filter((recipient) => recipient.optional).map((recipient) => recipient.key),
  );
  if (
    input.scope !== current.scope ||
    input.version !== current.version ||
    input.keys.some((key) => !optional.has(key))
  ) {
    throw new ClientError("CONFLICT", "AI data sharing changed. Review it again.");
  }
  await deps.prisma.$transaction(async (tx) => {
    for (const recipientKey of input.keys)
      await tx.aiDataDecline.upsert({
        where: {
          userId_spaceId_recipientKey: {
            userId: actor.userId,
            spaceId: actor.spaceId,
            recipientKey,
          },
        },
        create: {
          userId: actor.userId,
          spaceId: actor.spaceId,
          recipientKey,
          version: current.version,
        },
        update: { version: current.version, declinedAt: new Date() },
      });
  });
  return { ok: true as const };
}
