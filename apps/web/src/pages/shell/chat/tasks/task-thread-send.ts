import { t } from "@lingui/core/macro";
import type { Bot, Group } from "@rakazo/contracts";
import type { TaskThread } from "@rakazo/core";
import { inferAttachmentMimeType, newClientId } from "@rakazo/core";
import { prepareImage } from "../../../../lib/composer/prepare-image";
import { uploadArtifactFile } from "../../../../lib/pages/artifact-open";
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

/** Uploads any attached files, then sends the reply as a taskReply bound to the helper's card. */
export async function sendTaskMessage(
  rpc: Pick<RpcClient, "threads">,
  spaceId: string | null,
  chat: Target | undefined,
  task: Pick<TaskThread, "botId" | "messageId" | "threadId">,
  text: string,
  files: readonly File[],
  clientNonce: string,
  imageHandling?: "file",
) {
  const target = taskTarget(chat, task);
  if (!target || !task.messageId) return;
  const expectedThreadId = "groupId" in target ? undefined : task.threadId;
  const artifactIds: string[] = [];
  for (const file of files) {
    const mimeType = inferAttachmentMimeType(file.name, file.type);
    if (!mimeType) throw new Error(t`Unsupported file type: ${file.name}`);
    const uploaded = await uploadArtifactFile(
      target,
      await prepareImage(file),
      {
        name: file.name,
        mimeType,
        clientNonce: uploadNonceFor(target, file),
        ...(expectedThreadId ? { expectedThreadId } : {}),
      },
      spaceId,
    );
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
    ...(expectedThreadId ? { expectedThreadId } : {}),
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
