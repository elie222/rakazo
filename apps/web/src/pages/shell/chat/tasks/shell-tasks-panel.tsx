import { bestEffort } from "@rakazo/logging/best-effort";
import type { ArtifactTarget } from "../../../../lib/pages/artifact-open";
import { useBoundSpaceId, useSpaceRpc } from "../../../../lib/query/space-rpc";
import { sendTaskMessage } from "./task-thread-send";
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
      tasks={state.tasks}
      selectedId={state.selectedId}
      onSelect={state.select}
      onClose={state.close}
      resolved={state.resolved}
      onToggleResolved={state.toggleResolved}
      onStop={(task) =>
        task.botId && task.messageId
          ? rpc.threads.stopHelper({ botId: task.botId, messageId: task.messageId })
          : Promise.resolve()
      }
      onReply={async (task, text, files) => {
        const target =
          chat && "groupId" in chat ? chat : { botId: task.botId ?? chat?.botId ?? "" };
        await sendTaskMessage(
          rpc,
          target,
          { text, files, replyToMessageId: task.messageId },
          spaceId,
        );
        await bestEffort("refresh the chat after a task reply", onRefresh());
      }}
      voice={phoneCalls ? { transcribe: voiceStatus?.transcribe } : null}
      artifactTarget={chat}
      members={state.taskBots}
      onShowInChat={(messageId) => {
        if (coversChat) state.close();
        onShowInChat(messageId);
      }}
    />
  );
}
