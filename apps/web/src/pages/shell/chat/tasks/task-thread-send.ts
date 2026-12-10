import type { Bot, Group } from "@rakazo/contracts";
import type { TaskThread } from "@rakazo/core";
import { newClientId } from "@rakazo/core";
import type { RpcClient } from "../../../../lib/query/rpc";
import type { TaskBot } from "./task-model";

type Target = { botId: string } | { groupId: string };

/** Where a task's calls go: a group's tasks live in the group's thread, a bot's in its own. */
export function taskTarget(chat: Target | undefined, task: Pick<TaskThread, "botId">) {
  if (chat && "groupId" in chat) return chat;
  const botId = task.botId ?? chat?.botId;
  return botId ? { botId } : undefined;
}

const chatKey = (target: Target) => ("groupId" in target ? target.groupId : target.botId);

/** Names each file's upload, so a retried reply asks the server for the artifact it already made. */
const uploadIds = new WeakMap<File, string>();

/**
 * Sends a reply to a task's card: its files go up first, as the chat's composer sends them. The
 * server hands it to the card's bot or its helper alone, and refuses it once the card or that bot
 * has left the chat, or when the browser has signed in to another account meanwhile.
 */
export async function sendTaskMessage(
  rpc: RpcClient,
  target: Target,
  input: {
    text: string;
    files: readonly File[];
    replyToMessageId: string;
    clientNonce: string;
    imageHandling?: "file";
    expectedThreadId?: string;
    expectedUserId?: string;
  },
  upload: (file: File, clientNonce: string) => Promise<{ id: string }>,
) {
  const artifactIds: string[] = [];
  for (const file of input.files) {
    const uploadId = uploadIds.get(file) ?? newClientId();
    uploadIds.set(file, uploadId);
    artifactIds.push((await upload(file, `task-reply:${chatKey(target)}:${uploadId}`)).id);
  }
  await rpc.threads.send({
    ...target,
    text: input.text,
    ...(artifactIds.length ? { artifactIds } : {}),
    replyToMessageId: input.replyToMessageId,
    taskReply: true,
    // As from the composer: a recipient that cannot read an image refuses it unless sent as a file.
    imageHandling: input.imageHandling ?? "confirm",
    clientNonce: input.clientNonce,
    ...(input.expectedThreadId ? { expectedThreadId: input.expectedThreadId } : {}),
    ...(input.expectedUserId ? { expectedUserId: input.expectedUserId } : {}),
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
