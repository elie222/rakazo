import type { Bot, Group } from "@rakazo/contracts";
import { inferAttachmentMimeType, newClientId } from "@rakazo/core";
import { readFileAsBase64 } from "../../../lib/composer/pending-attachments";
import { prepareImage } from "../../../lib/composer/prepare-image";
import type { RpcClient } from "../../../lib/query/rpc";
import type { TaskBot } from "./task-threads";

type Target = { botId: string } | { groupId: string };

/**
 * Sends a message from the tasks panel: its files go up first, as the chat's composer sends
 * them, then the words with them, as a reply to a task's card when one is given.
 */
export async function sendTaskMessage(
  rpc: RpcClient,
  target: Target,
  input: { text: string; files: readonly File[]; replyToMessageId?: string },
) {
  const artifactIds: string[] = [];
  for (const picked of input.files) {
    const mimeType = inferAttachmentMimeType(picked.name, picked.type);
    if (!mimeType) throw new Error(`Unsupported file type: ${picked.name}`);
    const file = await prepareImage(picked);
    const contentBase64 = await readFileAsBase64(file);
    const artifact = await rpc.artifacts.create({
      ...target,
      name: picked.name,
      mimeType,
      contentBase64,
      clientNonce: newClientId(),
    });
    artifactIds.push(artifact.id);
  }
  await rpc.threads.send({
    ...target,
    text: input.text,
    ...(artifactIds.length ? { artifactIds } : {}),
    ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
    clientNonce: newClientId(),
  });
}

/**
 * A group chat's bots for the tasks panel: its members, then any bot that ran a task here and has
 * since left or been deleted, marked removed so its tasks stay readable but take no reply.
 */
export function groupTaskBots(
  group: Pick<Group, "members"> | null | undefined,
  ownerIds: readonly (string | undefined)[],
  known: readonly Pick<Bot, "id" | "name" | "color" | "avatarSet">[],
): TaskBot[] {
  if (!group) return [];
  const members: TaskBot[] = group.members.map((member) => ({
    id: member.botId,
    name: member.name,
    color: member.color,
    avatarSet: member.avatarSet,
  }));
  const seen = new Set(members.map((member) => member.id));
  for (const id of ownerIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const bot = known.find((candidate) => candidate.id === id);
    members.push({
      id,
      name: bot?.name ?? "",
      color: bot?.color ?? "",
      avatarSet: bot?.avatarSet,
      removed: true,
    });
  }
  return members;
}
