import type { Bot, Group, ThreadMessage } from "@rakazo/contracts";
import {
  chatTaskLayout,
  collectTaskThreads,
  needsYouCount,
  withoutTaskMessages,
} from "@rakazo/core";
import { useMemo, useState } from "react";
import type { Panel } from "../../right-panel-state";
import type { TaskBot, TaskThreadsValue } from "./task-model";
import { useResolvedTasks } from "./task-model";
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
  userId,
  answerableAskIds,
}: {
  messages: readonly ThreadMessage[] | undefined;
  group: Group | undefined;
  bots: readonly Bot[];
  archivedBots: readonly Bot[];
  panel: Panel | null;
  setPanel: (panel: Panel | null) => void;
  transcript: Transcript;
  userId?: string;
  answerableAskIds?: ReadonlySet<string>;
}) {
  const taskBots = useMemo<TaskBot[]>(() => {
    const owners = (messages ?? []).flatMap((message) =>
      message.blocks.some((block) => block.kind === "subagent") ? [message.botId] : [],
    );
    return groupTaskBots(group, owners, [...bots, ...archivedBots]);
  }, [messages, group, bots, archivedBots]);
  const tasks = useMemo(
    () => collectTaskThreads(messages ?? [], answerableAskIds),
    [messages, answerableAskIds],
  );
  const taskById = useMemo(() => new Map(tasks.map((task) => [task.agentId, task])), [tasks]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [resolved, toggleResolved] = useResolvedTasks(userId);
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
  // A task shares its line with the others its message started, so the chat leaves those cards out.
  const chatTranscript = useMemo(
    () => withoutTaskMessages(transcript, layout.hidden),
    [layout, transcript],
  );
  return {
    tasks,
    taskBots,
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
