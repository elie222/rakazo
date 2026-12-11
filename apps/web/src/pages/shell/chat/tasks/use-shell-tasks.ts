import type { Bot, Group, ThreadMessage } from "@rakazo/contracts";
import {
  chatTaskLayout,
  collectTaskThreads,
  needsYouCount,
  withoutTaskMessages,
} from "@rakazo/core";
import { useMemo, useState } from "react";
import { useBoundSpaceId } from "../../../../lib/query/space-rpc";
import type { Panel } from "../../right-panel-state";
import type { TaskBot, TaskThreadsValue } from "./task-model";
import { useResolvedTasks } from "./task-model";
import { groupTaskBots } from "./task-thread-send";

/**
 * Background helpers shown as task threads: a row in the chat that opens in the side panel.
 */
export function useShellTasks<
  T extends { messages: ThreadMessage[]; folded: ReadonlyMap<string, readonly ThreadMessage[]> },
>({
  messages,
  chatKey,
  group,
  bots,
  archivedBots,
  panel,
  setPanel,
  transcript,
  userId,
  answerableAskIds,
}: {
  messages: readonly ThreadMessage[] | undefined;
  chatKey: string;
  group: Group | undefined;
  bots: readonly Bot[];
  archivedBots: readonly Bot[];
  panel: Panel;
  setPanel: (panel: Panel) => void;
  transcript: T;
  userId: string | undefined;
  answerableAskIds: ReadonlySet<string>;
}) {
  const spaceId = useBoundSpaceId();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [resolved, toggleResolved] = useResolvedTasks(userId, spaceId);

  const tasks = useMemo(
    () => collectTaskThreads(messages ?? [], answerableAskIds),
    [messages, answerableAskIds],
  );
  const tasksByAgent = useMemo(() => new Map(tasks.map((task) => [task.agentId, task])), [tasks]);
  const layout = useMemo(() => chatTaskLayout(messages ?? [], tasks), [messages, tasks]);
  const chatTranscript = useMemo(
    () => withoutTaskMessages(transcript, layout.hidden),
    [transcript, layout.hidden],
  );
  const taskBots = useMemo<TaskBot[] | undefined>(
    () =>
      groupTaskBots(
        group,
        tasks.map((task) => task.botId),
        [...bots, ...archivedBots],
      ),
    [group, tasks, bots, archivedBots],
  );
  const context = useMemo<TaskThreadsValue>(
    () => ({
      open: (agentId) => {
        setSelectedId(agentId);
        setPanel("tasks");
      },
      selectedId: panel === "tasks" ? selectedId : null,
      resolved,
      tasks: tasksByAgent,
      layout,
    }),
    [panel, selectedId, resolved, tasksByAgent, layout, setPanel],
  );

  return {
    tasks,
    taskBots,
    chatKey,
    context,
    chatTranscript,
    selectedId,
    userId,
    select: setSelectedId,
    resolved,
    toggleResolved,
    close: () => setPanel(null),
    header: {
      total: tasks.length,
      working: tasks.filter((task) => task.run === "working").length,
      needsYou: needsYouCount(tasks, resolved),
      open: panel === "tasks",
      onToggle: () => {
        setSelectedId(null);
        setPanel(panel === "tasks" ? null : "tasks");
      },
    },
  };
}

export type ShellTasks = ReturnType<typeof useShellTasks>;
