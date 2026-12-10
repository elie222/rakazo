import { bestEffort } from "@rakazo/logging/best-effort";
import { uploadAttachment } from "../../../../lib/composer/upload-attachment";
import type { ArtifactTarget } from "../../../../lib/pages/artifact-open";
import { useBoundSpaceId, useSpaceRpc } from "../../../../lib/query/space-rpc";
import { sendTaskMessage, taskTarget } from "./task-thread-send";
import { TaskThreadsPanel } from "./task-threads-panel";
import type { ShellTasks } from "./use-shell-tasks";

/** The side panel's tasks for the open chat, wired to the helper and reply calls. */
export function ShellTasksPanel({
  state,
  chat,
  phoneCalls,
  voiceStatus,
  coversChat,
  onRefresh,
  onShowInChat,
}: {
  state: ShellTasks;
  chat: ArtifactTarget | undefined;
  phoneCalls: boolean;
  voiceStatus: { transcribe: boolean } | null | undefined;
  coversChat: boolean;
  onRefresh: () => Promise<unknown>;
  onShowInChat: (messageId: string) => void;
}) {
  const rpc = useSpaceRpc();
  const spaceId = useBoundSpaceId() ?? null;
  return (
    <TaskThreadsPanel
      key={chat ? ("groupId" in chat ? chat.groupId : chat.botId) : ""}
      tasks={state.tasks}
      selectedId={state.selectedId}
      onSelect={state.select}
      onClose={state.close}
      resolved={state.resolved}
      onToggleResolved={state.toggleResolved}
      onStop={(task) => {
        const target = taskTarget(chat, task);
        return target && task.messageId
          ? rpc.threads.stopHelper({ ...target, messageId: task.messageId })
          : Promise.resolve();
      }}
      onReply={async (task, text, files, clientNonce, imageHandling) => {
        const target = taskTarget(chat, task);
        if (!target || !task.messageId) return;
        await sendTaskMessage(
          rpc,
          target,
          {
            text,
            files,
            replyToMessageId: task.messageId,
            clientNonce,
            imageHandling,
            expectedThreadId: task.threadId,
            expectedUserId: state.userId ?? undefined,
          },
          (file, uploadNonce) =>
            uploadAttachment(
              target,
              file,
              uploadNonce,
              spaceId,
              "groupId" in target ? undefined : task.threadId,
            ),
        );
        await bestEffort("refresh the chat after a task reply", onRefresh());
      }}
      voice={phoneCalls ? { transcribe: voiceStatus?.transcribe } : null}
      artifactTarget={chat}
      members={state.taskBots}
      meId={state.userId}
      onShowInChat={(messageId) => {
        if (coversChat) state.close();
        onShowInChat(messageId);
      }}
    />
  );
}
