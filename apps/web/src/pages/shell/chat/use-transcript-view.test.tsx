import type { ThreadMessage, ThreadSnapshot } from "@rakazo/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { useTranscriptView } from "./use-transcript-view";

function view(snapshot: ThreadSnapshot) {
  let result!: ReturnType<typeof useTranscriptView>;
  function Chat() {
    result = useTranscriptView({
      snapshot,
      inGroup: true,
      groupId: "group",
      active: undefined,
      activeGroup: undefined,
      bots: [],
      archivedBots: [],
      rightPanel: { panel: null, setPanel: () => {} },
      meId: "reader",
    });
    return null;
  }
  renderToStaticMarkup(<Chat />);
  return result;
}

it("counts an off-page task without inserting its card into chat, and uses the loaded card when it changes", () => {
  const block = {
    kind: "subagent",
    runId: "helper",
    agentId: "call",
    name: "Review",
    task: "Review notes",
    status: "running",
  } as const;
  const card: ThreadMessage = {
    id: "card",
    threadId: "thread",
    seq: 1,
    role: "bot",
    createdAt: "2026-01-01T00:00:00Z",
    blocks: [block],
  };
  const recent: ThreadMessage = {
    ...card,
    id: "recent",
    seq: 101,
    role: "user",
    blocks: [{ kind: "text", text: "Continue" }],
  };
  const snapshot: ThreadSnapshot = {
    groupId: "group",
    threadId: "thread",
    cursor: 105,
    olderCursor: 101,
    run: {
      id: "helper",
      userId: "reader",
      botId: "bot",
      taskId: "task",
      threadId: "helper-thread",
      trigger: "helper",
      status: "waiting_input",
      routineId: null,
      modelProvider: null,
      modelId: null,
      error: null,
      createdAt: card.createdAt,
      startedAt: null,
      completedAt: null,
    },
    messages: [recent],
    activeTaskMessages: [
      card,
      {
        ...card,
        id: "ask",
        seq: 2,
        runId: "helper",
        blocks: [{ kind: "ask", text: "Which notes?" }],
      },
    ],
  };
  const reopened = view(snapshot);
  expect(reopened.transcriptProps.transcript.messages.map((message) => message.id)).toEqual([
    "recent",
  ]);
  expect(reopened.transcriptProps.olderCursor).toBe(101);
  expect(reopened.tasks.header).toMatchObject({ total: 1, working: 1, needsYou: 1 });
  const legacy = view({
    ...snapshot,
    legacyTaskRunIds: { [card.id]: "helper" },
    activeTaskMessages: snapshot.activeTaskMessages?.map((message) =>
      message.id === card.id ? { ...card, blocks: [{ ...block, runId: undefined }] } : message,
    ),
  });
  expect(legacy.tasks.tasks[0]?.ask?.id).toBe("ask");

  const settled: ThreadMessage = {
    ...card,
    blocks: [{ ...block, status: "completed" }],
  };
  const expanded = view({ ...snapshot, messages: [settled, recent], olderCursor: null });
  expect(expanded.tasks.header).toMatchObject({ total: 1, working: 0, needsYou: 1 });
  expect(expanded.transcriptProps.transcript.messages.map((message) => message.id)).toEqual([
    "card",
    "recent",
  ]);
});
