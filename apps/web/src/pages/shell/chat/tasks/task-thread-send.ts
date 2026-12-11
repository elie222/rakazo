import type { Bot, Group } from "@rakazo/contracts";
import type { TaskThread } from "@rakazo/core";
import { newClientId } from "@rakazo/core";
import type { RpcClient } from "../../../../lib/query/rpc";
import type { TaskBot } from "./task-model";

type Target = { botId: string } | { groupId: string };

/** Where a task's calls go: a group's tasks live in the group's thread, a bot's in its own. */
export function taskTarget(
  chat: Target | undefined,
  task: Pick<TaskThread, "botId">,
): Target | undefined {
  if (chat && "groupId" in chat) return chat;
  if (task.botId) return { botId: task.botId };
  return chat;
}

const fileUploadNonces = new WeakMap<File, string>();

function uploadNonceFor(target: Target, file: File): string {
  let id = fileUploadNonces.get(file);
  if (!id) {
    id = newClientId();
    fileUploadNonces.set(file, id);
  }
  const targetKey = "groupId" in target ? `group:${target.groupId}` : `bot:${target.botId}`;
  return `task-attachment:${targetKey}:${id}`;
}

/**
 * Uploads any attached files (carrying expectedUserId and expectedThreadId) and sends the
 * reply as a strict taskReply bound to the helper's card, chat thread, and signed-in user.
 */
export async function sendTaskMessage(
  rpc: Pick<RpcClient, "threads">,
  chat: Target | undefined,
  task: Pick<TaskThread, "botId" | "messageId" | "threadId">,
  text: string,
  files: readonly File[],
  clientNonce: string,
  upload: (target: Target, file: File, uploadNonce: string) => Promise<{ id: string }>,
  imageHandling?: "file",
  expectedUserId?: string,
) {
  const target = taskTarget(chat, task);
  if (!target || !task.messageId) return;
  const artifactIds: string[] = [];
  for (const file of files) {
    const uploaded = await upload(target, file, uploadNonceFor(target, file));
    artifactIds.push(uploaded.id);
  }
  return rpc.threads.send({
    ...target,
    replyToMessageId: task.messageId,
    taskReply: true,
    ...(text ? { text } : {}),
    ...(artifactIds.length ? { artifactIds } : {}),
    ...(artifactIds.length ? { imageHandling: imageHandling ?? "confirm" } : {}),
    clientNonce,
    ...("groupId" in target || !task.threadId ? {} : { expectedThreadId: task.threadId }),
    ...(expectedUserId ? { expectedUserId } : {}),
  });
}

/** Bots shown as task owners in a group chat: current members plus any removed owner still on a card. */
export function groupTaskBots(
  group: Group | undefined,
  ownerIds: readonly (string | undefined)[],
  known: readonly Bot[],
): TaskBot[] | undefined {
  if (!group) return undefined;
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
