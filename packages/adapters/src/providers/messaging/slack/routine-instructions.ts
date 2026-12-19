import type { Actor } from "@rakazo/contracts";
import { sanitizeMessagingLabel } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { installationSenderAddress } from "../../../messaging/installed-messaging-surface.js";

const MENTION = /<([@#])([UWCG][A-Z0-9]{2,31})(?:\|([^<>\r\n|]{1,120}))?>/g;
const MAX_LOOKUPS = 12;

function mentionId(prefix: string, id: string) {
  if (prefix === "@" ? /^[UW]/.test(id) : /^[CG]/.test(id)) return id;
}

function cleanLabel(id: string, value?: string | null) {
  if (!value) return;
  const label = sanitizeMessagingLabel(value).replace(/^[@#]/, "");
  if (label && label !== id) return label;
}

type RoutineInstruction = { id: string; userId: string; prompt: string };

/**
 * Only use names already observed in this viewer's installation for this bot. Never use a
 * workspace-wide lookup or a teammate's installation to fill a name into a routine.
 */
export async function displaySlackRoutineInstructions(
  prisma: PrismaClient,
  actor: Actor,
  botId: string,
  rows: readonly RoutineInstruction[],
): Promise<Map<string, string>> {
  const own = rows.filter((row) => row.userId === actor.userId);
  const requested = new Set<string>();
  for (const { prompt } of own) {
    for (const [, prefix, ref, label] of prompt.matchAll(MENTION)) {
      if (requested.size === MAX_LOOKUPS) break;
      if (!prefix || !ref) continue;
      const id = mentionId(prefix, ref);
      if (id && !cleanLabel(id, label)) requested.add(id);
    }
  }
  const names = new Map<string, string>();
  if (requested.size) {
    const installations = await prisma.messagingInstallation.findMany({
      where: { provider: "slack", spaceId: actor.spaceId, userId: actor.userId, botId },
      select: { id: true, workspaceId: true },
      take: 2,
    });
    const installation = installations.length === 1 ? installations[0] : undefined;
    // A bare mention says nothing about which Slack workspace it came from.
    if (installation) {
      const prefix = `${installation.id}:`;
      const conversation = {
        provider: "slack",
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId,
        workspaceId: installation.workspaceId,
        thread: { isNot: null },
        bot: { userId: actor.userId, archivedAt: null },
      };
      const [channels, people] = await Promise.all([
        // The inbox exposes the channel's own label once its scoped thread exists.
        prisma.externalConversation.findMany({
          where: {
            ...conversation,
            externalKey: {
              in: [...requested].filter((id) => /^[CG]/.test(id)).map((id) => prefix + id),
            },
          },
          select: { externalKey: true, displayName: true },
        }),
        Promise.all(
          [...requested]
            .filter((id) => /^[UW]/.test(id))
            .map(async (id) => {
              const senderId = installationSenderAddress(installation.workspaceId, id);
              const observed = await prisma.externalMessage.findFirst({
                where: {
                  senderId,
                  senderIsBot: false,
                  // The source row can outlive pruning, which clears its transcript link.
                  threadMessageId: { not: null },
                  senderName: { notIn: [id, senderId] },
                  externalConversation: { ...conversation, externalKey: { startsWith: prefix } },
                },
                orderBy: [{ createdAt: "desc" }, { id: "desc" }],
                select: { senderName: true },
              });
              return [id, observed?.senderName] as const;
            }),
        ),
      ]);
      for (const [id, value] of [
        ...channels.map(
          ({ externalKey, displayName }) =>
            [externalKey.slice(prefix.length), displayName] as const,
        ),
        ...people,
      ]) {
        const name = cleanLabel(id, value);
        if (name) names.set(id, name);
      }
    }
  }
  const displays = new Map<string, string>();
  for (const { id, prompt, userId } of rows) {
    const display = prompt.replace(
      MENTION,
      (source: string, prefix: string, ref: string, label?: string) => {
        if (!mentionId(prefix, ref)) return source;
        const name =
          cleanLabel(ref, label) ?? (userId === actor.userId ? names.get(ref) : undefined);
        return name ? prefix + name : source;
      },
    );
    if (display !== prompt) displays.set(id, display);
  }
  return displays;
}
