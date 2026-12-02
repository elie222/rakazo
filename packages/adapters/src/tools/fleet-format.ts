import type { AdapterContext } from "@rakazo/adapter-kit";
import { canonicalPiProviderId, isAttachmentImageMimeType } from "@rakazo/contracts";
import { CARD_TITLE_ESCAPED_CHARACTERS, redactSecrets } from "@rakazo/core";
import { storedMessageBlocks } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { attachedImageArtifactIds, resolveUpdateBotAvatar } from "../bots/bot-avatar.js";
import { parseUpdateBotPatch } from "../bots/update-bot-patch.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { listPiCatalog, scriptedCatalogEntry } from "../runtime/pi/models/pi-models.js";

type Member = { id: string; name: string };

export function singleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

const CARD_TITLE_ESCAPED = new RegExp(CARD_TITLE_ESCAPED_CHARACTERS, "g");

/** A name in a card title, which renders as Markdown: one line, and no links or emphasis. */
export function cardName(value: string): string {
  return singleLine(value).replace(CARD_TITLE_ESCAPED, "\\$&");
}

/** The first given text field a credential of this run would be redacted from, as a refusal. */
export function credentialField(
  fields: Record<string, unknown>,
  secrets: readonly string[],
): string | undefined {
  const field = Object.entries(fields).find(
    ([, value]) => typeof value === "string" && redactSecrets(value, [...secrets]) !== value,
  )?.[0];
  return field ? `${field} cannot contain credentials.` : undefined;
}

/**
 * Tag, zero-width and bidirectional control characters render as nothing on a plain-text card
 * while the child's model still reads them, so the owner could approve text they cannot see.
 */
const INVISIBLE_CHARACTERS =
  /[\u{E0000}-\u{E007F}\u200B-\u200F\u2060-\u2064\u202A-\u202E\u2066-\u2069\uFEFF]/u;

/** The first given text field holding characters the card would not show, as a refusal. */
export function invisibleField(fields: Record<string, string>): string | undefined {
  const field = Object.entries(fields).find(([, value]) => INVISIBLE_CHARACTERS.test(value))?.[0];
  return field ? `${field} contains invisible characters.` : undefined;
}

export function memberNames(members: Member[]): string {
  return members.map((member) => singleLine(member.name)).join(", ");
}

/** A bot's model as its own settings read shows it: the space default is marked "(default)". */
export function botModelLabel(
  bot: { modelProvider: string | null; modelId: string | null },
  fallback: { provider: string | null; model: string | null },
): string {
  if (bot.modelProvider && bot.modelId) return modelLabel(bot.modelProvider, bot.modelId);
  return `${modelLabel(fallback.provider, fallback.model)} (default)`;
}

export function modelLabel(provider: string | null, model: string | null): string {
  if (!provider || !model) return "Default model";
  const catalog = [...listPiCatalog(), scriptedCatalogEntry];
  const catalogProvider = canonicalPiProviderId(provider);
  const entry = catalog.find((item) => item.provider === catalogProvider && item.id === model);
  const providerName =
    catalog.find((item) => item.provider === catalogProvider)?.providerName ?? provider;
  return entry ? `${entry.providerName}: ${entry.label}` : `${model} (${providerName})`;
}

export function issueMessage(error: {
  issues: Array<{ path: PropertyKey[]; message: string }>;
}): string {
  return error.issues
    .map((issue) =>
      issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message,
    )
    .join("; ");
}

export function formatTime(date: Date, timezone: string): string {
  const local = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
  return `${local} ${timezone}`;
}

/** update_bot on the calling bot's own profile. */
export async function updateOwnBotFromTool(
  deps: ExecutorDeps,
  run: { id: string; spaceId: string; userId: string; sourceMessageId: string | null },
  threadId: string,
  bot: { id: string; name: string },
  args: Record<string, unknown>,
  context: AdapterContext,
) {
  const parsed = parseUpdateBotPatch(args);
  if ("error" in parsed) return parsed;
  const patch = parsed.patch;
  const wantsImage = args.artifact_id !== undefined || args.use_attached_image === true;
  let sourceImageArtifactIds: string[] = [];
  if (wantsImage && run.sourceMessageId) {
    const source = await deps.prisma.message.findUnique({
      where: { id: run.sourceMessageId },
      select: { id: true, blocks: true, threadId: true },
    });
    if (source?.threadId === threadId) {
      sourceImageArtifactIds = attachedImageArtifactIds(storedMessageBlocks(source));
    }
  }
  const avatar = await resolveUpdateBotAvatar({
    color: args.color,
    artifactId: args.artifact_id,
    useAttachedImage: args.use_attached_image,
    sourceImageArtifactIds,
    loadArtifact: async (id) => {
      if (!deps.artifacts) return null;
      const row = await deps.prisma.artifact.findFirst({
        where: { id, spaceId: run.spaceId },
        select: { mimeType: true, storageKey: true },
      });
      if (!row || !isAttachmentImageMimeType(row.mimeType)) return null;
      return (
        (await bestEffort(
          "read a bot avatar artifact",
          deps.artifacts.get(row.storageKey, context),
        )) ?? null
      );
    },
  });
  if ("error" in avatar && avatar.error !== "missing") {
    return { error: avatar.error };
  }
  if ("color" in avatar) patch.color = avatar.color;
  if (Object.keys(patch).length === 0) {
    return {
      error:
        "Provide at least one of name, description, notifyOnFinish, color, artifact_id, or use_attached_image.",
    };
  }
  const updated = await deps.prisma.bot.update({
    where: { id: bot.id },
    data: patch,
    select: {
      id: true,
      name: true,
      description: true,
      color: true,
      notifyOnFinish: true,
      dailyCheckIns: true,
    },
  });
  try {
    await deps.events.append({
      spaceId: run.spaceId,
      threadId: threadId,
      botId: bot.id,
      runId: run.id,
      type: "bot.updated",
      payload: {
        botId: updated.id,
        name: updated.name,
        description: updated.description,
      },
    });
  } catch (error) {
    getLogger().error("bot.updated notification", error);
  }
  return {
    ok: true,
    botId: updated.id,
    name: updated.name,
    description: updated.description,
    avatar: updated.color.startsWith("data:image/") ? "image" : updated.color,
    notifyOnFinish: updated.notifyOnFinish,
    dailyCheckIns: updated.dailyCheckIns,
  };
}
