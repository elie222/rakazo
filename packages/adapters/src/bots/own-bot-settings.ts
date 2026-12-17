import type { AdapterContext, SecretStore } from "@rakazo/adapter-kit";
import { VoiceAccountError } from "@rakazo/adapter-kit";
import type { Actor, BotSettingsValues, VoiceInfo } from "@rakazo/contracts";
import { ThinkingLevelSchema } from "@rakazo/contracts";
import type { PrismaClient, ValidatedCliConnection } from "@rakazo/db";
import { findDefaultVoiceCredential, ModelLockedError, readSpacePolicy } from "@rakazo/db";
import {
  connectedModelChoices,
  echoedQuery,
  resolveModelChoice,
  words,
} from "../models/model-choice.js";
import { prepareAllowedThinkingLevels, validateBotModelChange } from "../models/model-selection.js";
import { OPENAI_COMPATIBLE_VOICE_PROVIDER_ID } from "../providers/voice/openai-compatible/openai-compatible-voice.js";
import type { FleetPrepareDeps } from "../tools/fleet-tools.js";
import { botModelLabel, modelLabel } from "../tools/fleet-tools.js";
import { createVoiceProvider } from "../voice/voice-factory.js";
import { resolveVoiceKey } from "../voice/voice-model-connection.js";

export type OwnBotSettingsRow = {
  name: string;
  description: string;
  instructions: string;
  color: string;
  notifyOnFinish: boolean;
  dailyCheckIns: boolean;
  modelProvider: string | null;
  modelId: string | null;
  thinkingLevel: string | null;
  autoSpeak: boolean;
  voiceId: string | null;
  replyMode: string;
  teamChatAmbientEnabled: boolean;
  teamChatRules: string;
  memoryScope: string | null;
  disabledBuiltinTools: string[];
};

/** Ids listed per connected provider; the rest are reachable by name. */
const MODELS_PER_PROVIDER = 15;
/** Serialized characters the model list may take, so connections cannot crowd out the rest of a read. */
const MODELS_LISTED_CHARS = 4_000;
/** Largest instructions page a settings read returns; the rest come on request by offset. */
const INSTRUCTIONS_PAGE_SIZE = 8_000;
/**
 * Ceiling for the whole serialized result of a paged read. The page competes with the description
 * and JSON escaping for the same budget, so the page shrinks until the result fits — with
 * headroom under the generic tool-result cut.
 */
const SERIALIZED_PAGE_LIMIT = 10_000;

/** A page must not end inside a UTF-16 surrogate pair. */
const endsWholeCharacter = (text: string, end: number) => {
  const last = text.charCodeAt(end - 1);
  return last < 0xd800 || last > 0xdbff;
};

/** `update_bot` with no fields: this bot's settings and the values it may set. */
export async function readOwnBotSettings(
  deps: FleetPrepareDeps,
  scope: Pick<Actor, "userId" | "spaceId">,
  bot: OwnBotSettingsRow,
  instructionsOffset = 0,
) {
  const modelDeps = { prisma: deps.prisma, ...deps.modelChange };
  const locked = (await readSpacePolicy(deps.prisma, scope.spaceId)).model;
  const effective = locked
    ? { provider: locked.provider, model: locked.modelId }
    : bot.modelProvider && bot.modelId
      ? { provider: bot.modelProvider, model: bot.modelId }
      : await deps.modelChange.defaultModel();
  const [choices, levels] = await Promise.all([
    connectedModelChoices(modelDeps, scope),
    effective.provider && effective.model
      ? prepareAllowedThinkingLevels(modelDeps, scope, effective.provider, effective.model)
      : undefined,
  ]);
  const providers = new Map<string, string[]>();
  for (const choice of choices) {
    const ids = providers.get(choice.providerName) ?? [];
    ids.push(`${choice.provider}/${choice.id}`);
    providers.set(choice.providerName, ids);
  }
  // One id per provider per round, so every provider, custom connections included, gets listed
  // before any gets a second; stop at the size budget and count the rest as `more`.
  // Providers are kept while their names fit; the rest are only counted.
  let room = MODELS_LISTED_CHARS;
  const groups: { provider: string; ids: string[]; listed: string[] }[] = [];
  for (const [provider, ids] of providers) {
    const cost = JSON.stringify({ provider, ids: [], more: ids.length }).length + 1;
    if (cost > room) continue;
    room -= cost;
    groups.push({ provider, ids, listed: [] });
  }
  const moreProviders = providers.size - groups.length;
  for (let round = 0; round < MODELS_PER_PROVIDER; round++) {
    for (const group of groups) {
      const id = group.ids[round];
      // Its serialized size, escapes included, plus the comma.
      const cost = id === undefined ? 0 : JSON.stringify(id).length + 1;
      if (id === undefined || cost > room) continue;
      group.listed.push(id);
      room -= cost;
    }
  }
  const models = groups.map(({ provider, ids, listed }) => ({
    provider,
    ids: listed,
    ...(ids.length > listed.length ? { more: ids.length - listed.length } : {}),
  }));
  const settings = (
    instructions: string,
    paging: { length: number; nextOffset: number | null } | null,
  ) => ({
    name: bot.name,
    description: bot.description,
    instructions,
    avatar: bot.color.startsWith("data:image/") ? "image" : bot.color,
    notifyOnFinish: bot.notifyOnFinish,
    dailyCheckIns: bot.dailyCheckIns,
    model: locked ? modelLabel(locked.provider, locked.modelId) : botModelLabel(bot, effective),
    thinkingLevel: bot.thinkingLevel ?? "default",
    readAloud: bot.autoSpeak,
    voice: bot.voiceId ?? "default",
    replyMode: bot.replyMode,
    teamChatAmbientEnabled: bot.teamChatAmbientEnabled,
    // Rules can be long, so only a whole read carries them, never a page of instructions.
    ...(bot.teamChatRules && !paging ? { teamChatRules: bot.teamChatRules } : {}),
    ...(bot.memoryScope ? { memoryScope: bot.memoryScope } : {}),
    disabledTools: bot.disabledBuiltinTools,
    models,
    ...(moreProviders ? { moreProviders } : {}),
    thinkingLevels: levels?.allowed ?? ThinkingLevelSchema.options,
    ...(paging
      ? {
          instructionsLength: paging.length,
          instructionsOffset,
          instructionsNextOffset: paging.nextOffset,
        }
      : {}),
  });
  const whole = settings(bot.instructions, null);
  if (JSON.stringify(whole).length <= SERIALIZED_PAGE_LIMIT) return whole;
  const total = bot.instructions.length;
  const paged = (end: number) =>
    settings(bot.instructions.slice(instructionsOffset, end), {
      length: total,
      nextOffset: end < total ? end : null,
    });
  // Serialized length only grows as the page grows, so the largest fitting end is a search.
  let low = instructionsOffset + 1;
  let high = Math.min(instructionsOffset + INSTRUCTIONS_PAGE_SIZE, total);
  let end = low;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (JSON.stringify(paged(mid)).length <= SERIALIZED_PAGE_LIMIT) {
      end = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (end < total && !endsWholeCharacter(bot.instructions, end)) end -= 1;
  // The rest of the settings can leave no room for any instructions; a page that does not
  // advance would send the model back to the same offset forever.
  if (end <= instructionsOffset || JSON.stringify(paged(end)).length > SERIALIZED_PAGE_LIMIT) {
    return {
      error: "Your settings are too large to read your instructions: shorten your description.",
    };
  }
  return paged(end);
}

/** The voices the settings screen offers: those of the user's default voice connection here. */
export async function listDefaultVoices(
  deps: {
    prisma: PrismaClient;
    secretStore: Pick<SecretStore, "load" | "put" | "delete" | "isRemote">;
    mcpAllowPrivateEndpoint?: boolean;
  },
  scope: Pick<Actor, "userId" | "spaceId">,
  context: AdapterContext,
): Promise<VoiceInfo[] | null> {
  const credential = await findDefaultVoiceCredential(deps.prisma, scope);
  const secret =
    credential &&
    (await deps.prisma.secret.findFirst({
      where: { id: credential.secretId, userId: scope.userId, spaceId: null },
    }));
  if (!credential || !secret) return null;
  const provider = createVoiceProvider(credential.provider, {
    allowPrivateEndpoint:
      credential.provider === OPENAI_COMPATIBLE_VOICE_PROVIDER_ID &&
      deps.mcpAllowPrivateEndpoint === true,
  });
  const plaintext = await deps.secretStore.load(secret.ciphertext, secret.id);
  const apiKey = await resolveVoiceKey(
    deps,
    { userId: scope.userId, spaceId: scope.spaceId },
    credential.provider,
    plaintext,
    context.signal,
  );
  return provider.listVoices(apiKey, context, {
    model: credential.speechModel || undefined,
    realtimeModel: credential.realtimeModel || undefined,
  });
}

const VOICES_SHOWN = 10;
/** A voice by id or name as people say it; "default" follows the account's voice. */
export function resolveVoiceChoice(
  voices: readonly VoiceInfo[],
  query: string,
): { ok: true; voiceId: string | null } | { ok: false; error: string } {
  const wanted = query.trim().toLowerCase();
  if (wanted === "default") return { ok: true, voiceId: null };
  const exact = voices.filter(
    (voice) => voice.id.toLowerCase() === wanted || voice.label.toLowerCase() === wanted,
  );
  const asked = words(query);
  const matches = exact.length
    ? exact
    : voices.filter((voice) => {
        const have = new Set(words(voice.label));
        return asked.length > 0 && asked.every((word) => have.has(word));
      });
  const [match] = matches;
  if (match && matches.length === 1) return { ok: true, voiceId: match.id };
  const named = (list: readonly VoiceInfo[]) =>
    list
      .slice(0, VOICES_SHOWN)
      .map((voice) => voice.label)
      .join(", ");
  return {
    ok: false,
    error: matches.length
      ? `"${echoedQuery(query)}" matches several voices. Ask the user which one: ${named(matches)}.`
      : `No voice matches "${echoedQuery(query)}". Voices: ${named(voices)}.`,
  };
}

/** The model, thinking, voice and read-aloud fields of `update_bot`, checked like the settings screen. */
export async function prepareOwnBotSettings(
  deps: FleetPrepareDeps,
  scope: Pick<Actor, "userId" | "spaceId">,
  bot: Pick<OwnBotSettingsRow, "modelProvider" | "modelId" | "thinkingLevel">,
  args: { model?: unknown; thinkingLevel?: unknown; readAloud?: unknown; voice?: unknown },
  listVoices: () => Promise<VoiceInfo[] | null> = async () => null,
): Promise<{ data: BotSettingsValues; validatedCli?: ValidatedCliConnection } | { error: string }> {
  const data: BotSettingsValues = {};
  if (args.readAloud !== undefined) {
    if (typeof args.readAloud !== "boolean") return { error: "readAloud must be true or false." };
    data.autoSpeak = args.readAloud;
  }
  if (typeof args.voice === "string" && args.voice.trim()) {
    let voices: VoiceInfo[] | null;
    try {
      voices = args.voice.trim().toLowerCase() === "default" ? [] : await listVoices();
    } catch (error) {
      if (error instanceof VoiceAccountError) return { error: error.message };
      return { error: "Could not list voices right now; try again." };
    }
    if (!voices) return { error: "Connect a voice provider first." };
    const voice = resolveVoiceChoice(voices, args.voice);
    if (!voice.ok) return { error: voice.error };
    data.voiceId = voice.voiceId;
  }
  const model = typeof args.model === "string" ? args.model.trim() : "";
  const level = typeof args.thinkingLevel === "string" ? args.thinkingLevel.trim() : "";
  if (!model && !level) return { data };
  // A model without catalog levels skips the shared check, so the level must be a real one first.
  if (level && !ThinkingLevelSchema.safeParse(level).success)
    return { error: `thinkingLevel must be one of: ${ThinkingLevelSchema.options.join(", ")}` };
  const modelDeps = { prisma: deps.prisma, ...deps.modelChange };
  const locked = (await readSpacePolicy(deps.prisma, scope.spaceId)).model;
  if (model && locked) return { error: new ModelLockedError().message };
  // Under a lock a level is checked against, and applies to, the model the Space runs.
  let provider = locked?.provider ?? bot.modelProvider;
  let modelId = locked?.modelId ?? bot.modelId;
  if (model) {
    const chosen = await resolveModelChoice(modelDeps, scope, {
      model,
      preferredProvider: bot.modelProvider ?? (await deps.modelChange.defaultModel()).provider,
    });
    if (!chosen.ok) return { error: chosen.error };
    provider = chosen.provider;
    modelId = chosen.model;
  }
  const validate = (thinkingLevel: string | null) =>
    validateBotModelChange(modelDeps, {
      ...scope,
      provider,
      model: modelId,
      thinkingLevel,
      current: locked
        ? { provider: locked.provider, model: locked.modelId }
        : { provider: bot.modelProvider, model: bot.modelId },
    });
  let validated = await validate(level || bot.thinkingLevel);
  // A new model keeps the current thinking level when it supports it, else uses its default.
  if (!validated.ok && !level && bot.thinkingLevel) validated = await validate(null);
  if (!validated.ok) return { error: validated.error };
  if (model) {
    data.modelProvider = validated.provider;
    data.modelId = validated.model;
  }
  // A bot's own model would keep the level from the locked one, so it follows the Space's.
  if (locked && (bot.modelProvider !== locked.provider || bot.modelId !== locked.modelId)) {
    data.modelProvider = null;
    data.modelId = null;
  }
  data.thinkingLevel = ThinkingLevelSchema.nullable().parse(validated.thinkingLevel);
  return { data, validatedCli: validated.validatedCli };
}
