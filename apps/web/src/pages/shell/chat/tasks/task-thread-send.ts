import { t } from "@lingui/core/macro";
import type { Bot, Group } from "@rakazo/contracts";
import { inferAttachmentMimeType, newClientId } from "@rakazo/core";
import { prepareImage } from "../../../../lib/composer/prepare-image";
import { uploadArtifactFile } from "../../../../lib/pages/artifact-open";
import type { RpcClient } from "../../../../lib/query/rpc";
import type { TaskBot, TaskThread } from "./task-model";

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
 * Sends a reply from a task's thread: its files go up first, as the chat's composer sends them,
 * then the words with them, as the answer to the task's open question or else a reply to its card.
 */
export async function sendTaskMessage(
  rpc: RpcClient,
  target: Target,
  input: {
    text: string;
    files: readonly File[];
    task: Pick<TaskThread, "messageId" | "ask">;
    clientNonce: string;
  },
  spaceId: string | null,
) {
  const replyToMessageId = input.task.ask?.id ?? input.task.messageId;
  const artifactIds: string[] = [];
  for (const picked of input.files) {
    const mimeType = inferAttachmentMimeType(picked.name, picked.type);
    if (!mimeType) throw new Error(t`Unsupported file type: ${picked.name}`);
    const file = await prepareImage(picked);
    const uploadId = uploadIds.get(picked) ?? newClientId();
    uploadIds.set(picked, uploadId);
    const artifact = await uploadArtifactFile(
      target,
      file,
      { name: picked.name, mimeType, clientNonce: `task-reply:${chatKey(target)}:${uploadId}` },
      spaceId,
    );
    artifactIds.push(artifact.id);
  }
  await rpc.threads.send({
    ...target,
    text: input.text,
    ...(artifactIds.length ? { artifactIds } : {}),
    ...(replyToMessageId ? { replyToMessageId } : {}),
    // As from the composer: a recipient that cannot read an image refuses it before it is sent.
    imageHandling: "confirm",
    clientNonce: input.clientNonce,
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
