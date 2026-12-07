import type { Bot, Group, ThreadMessage } from "@rakazo/contracts";
import { useMemo, useState } from "react";
import type { Panel } from "../../right-panel-state";
import type { TaskBot, TaskThreadsValue } from "./task-model";
import {
  chatTaskLayout,
  collectTaskThreads,
  needsYouCount,
  taskThreadReplyIds,
  useResolvedTasks,
  withoutTaskMessages,
} from "./task-model";
import { groupTaskBots } from "./task-thread-send";

/**
 * Background helpers shown as task threads: a row in the chat that opens in the side panel. In a
 * group each task is one bot's, so its members, and any bot that left, mark whose.
 */
export function useShellTasks<
  Transcript extends {
    messages: ThreadMessage[];
    folded: ReadonlyMap<string, readonly ThreadMessage[]>;
  },
>({
  messages,
  group,
  bots,
  archivedBots,
  panel,
  setPanel,
  transcript,
}: {
  messages: readonly ThreadMessage[] | undefined;
  group: Group | undefined;
  bots: readonly Bot[];
  archivedBots: readonly Bot[];
  panel: Panel | null;
  setPanel: (panel: Panel | null) => void;
  transcript: Transcript;
}) {
  const taskBots = useMemo<TaskBot[]>(() => {
    const owners = (messages ?? []).flatMap((message) =>
      message.blocks.some((block) => block.kind === "subagent") ? [message.botId] : [],
    );
    return groupTaskBots(group, owners, [...bots, ...archivedBots]);
  }, [messages, group, bots, archivedBots]);
  const tasks = useMemo(() => collectTaskThreads(messages ?? [], taskBots), [messages, taskBots]);
  const taskById = useMemo(() => new Map(tasks.map((task) => [task.agentId, task])), [tasks]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [resolved, toggleResolved] = useResolvedTasks();
  const layout = useMemo(() => chatTaskLayout(messages ?? [], tasks), [messages, tasks]);
  const context = useMemo<TaskThreadsValue>(
    () => ({
      selectedId: panel === "tasks" ? selectedId : null,
      open: (agentId) => {
        setSelectedId(agentId);
        setPanel("tasks");
      },
      resolved,
      tasks: taskById,
      layout,
    }),
    [panel, selectedId, setPanel, resolved, taskById, layout],
  );
  // Replies to a helper live in its thread, and a task shares its line with the others its
  // message started, so the chat leaves those messages out.
  const chatTranscript = useMemo(() => {
    const inThreads = taskThreadReplyIds(tasks);
    for (const id of layout.hidden) inThreads.add(id);
    return withoutTaskMessages(transcript, inThreads);
  }, [tasks, layout, transcript]);
  return {
    tasks,
    taskBots,
    context,
    chatTranscript,
    selectedId,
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
