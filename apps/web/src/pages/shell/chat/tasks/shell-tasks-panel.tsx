import { bestEffort } from "@rakazo/logging/best-effort";
import { uploadAttachment } from "../../../../lib/composer/upload-attachment";
import type { ArtifactTarget } from "../../../../lib/pages/artifact-open";
import { useBoundSpaceId, useSpaceRpc } from "../../../../lib/query/space-rpc";
import { sendTaskMessage, taskTarget } from "./task-thread-send";
import { TaskThreadsPanel } from "./task-threads-panel";
import type { ShellTasks } from "./use-shell-tasks";

/** Connects the side panel's task list and detail thread to the open chat's RPCs and uploads. */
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
  voiceStatus: { transcribe?: boolean } | null | undefined;
  coversChat: boolean;
  onRefresh: () => Promise<unknown>;
  onShowInChat: (messageId: string) => void;
}) {
  const rpc = useSpaceRpc();
  const spaceId = useBoundSpaceId();
  return (
    <TaskThreadsPanel
      key={state.chatKey}
      tasks={state.tasks}
      selectedId={state.selectedId}
      onSelect={state.select}
      onClose={state.close}
      resolved={state.resolved}
      onToggleResolved={state.toggleResolved}
      onStop={async (task) => {
        const target = taskTarget(chat, task);
        if (!target || !task.messageId) return;
        await rpc.threads.stopHelper({ ...target, messageId: task.messageId });
        await bestEffort("refresh the chat after stopping a task", onRefresh());
      }}
      onReply={async (task, text, files, clientNonce, imageHandling) => {
        await sendTaskMessage(
          rpc,
          chat,
          task,
          text,
          files,
          clientNonce,
          (target, file, uploadNonce) =>
            uploadAttachment(
              target,
              file,
              uploadNonce,
              spaceId ?? null,
              "groupId" in target ? undefined : task.threadId,
              state.userId,
            ),
          imageHandling,
          state.userId,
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
