import type { ThreadMessage } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  chatTaskLayout,
  collectTaskThreads,
  liveHelperMessageId,
  needsYouCount,
  taskDisplayState,
  taskSteps,
  withoutTaskMessages,
} from "./helper-tasks.js";

function msg(
  id: string,
  role: "user" | "bot",
  blocks: ThreadMessage["blocks"],
  extra: Partial<ThreadMessage> = {},
): ThreadMessage {
  return {
    id,
    threadId: "thread-1",
    seq: Number(id.replace(/\D/g, "")) || 1,
    role,
    blocks,
    createdAt: "2026-12-10T10:00:00.000Z",
    ...extra,
  };
}

describe("collectTaskThreads", () => {
  it("keeps repeated call ids independent while joining live and saved copies of one task", () => {
    const card = {
      kind: "subagent" as const,
      agentId: "call_0",
      name: "Research",
      task: "Look up venues",
      status: "completed" as const,
    };
    const messages = [
      msg("m1", "bot", [card], { runId: "first-turn" }),
      msg(liveHelperMessageId("call_0", "next-turn"), "bot", [{ ...card, status: "running" }], {
        runId: "next-turn",
      }),
      msg("m3", "bot", [card], { runId: "next-turn" }),
      msg("m4", "bot", [card]),
      msg("m5", "bot", [card]),
      msg("m6", "bot", [{ ...card, runId: "helper-run" }]),
      msg("m7", "bot", [{ ...card, runId: "other-helper-run" }]),
    ];
    const tasks = collectTaskThreads(messages);
    expect(tasks.map((task) => task.messageId)).toEqual(["m1", "m3", "m4", "m5", "m6", "m7"]);
    const resolved = new Set([tasks[1]!.id]);
    expect(tasks.map((task) => taskDisplayState(task, resolved))).toEqual([
      "review",
      "done",
      "review",
      "review",
      "review",
      "review",
    ]);
    expect(chatTaskLayout(messages, tasks).hidden).toEqual(new Set(["m3"]));
  });

  it("shows only the task bot's explicit answers to its user replies, without hiding chat messages", () => {
    const messages = [
      msg(
        "card",
        "bot",
        [
          {
            kind: "subagent",
            agentId: "call_0",
            name: "Research",
            task: "Check",
            status: "completed",
          },
        ],
        { botId: "owner" },
      ),
      msg("question", "user", [{ kind: "text", text: "Which venue?" }], {
        replyToMessageId: "card",
        runId: "reply-run",
      }),
      msg("unrelated", "bot", [{ kind: "text", text: "Other work" }], {
        botId: "owner",
        runId: "reply-run",
      }),
      msg("other-bot", "bot", [], { replyToMessageId: "question", botId: "other" }),
      msg("answer", "bot", [{ kind: "text", text: "Venue A" }], {
        botId: "owner",
        replyToMessageId: "question",
      }),
    ];
    const tasks = collectTaskThreads(messages);
    expect(tasks[0]?.replies.map((reply) => reply.id)).toEqual(["question", "answer"]);
    expect(chatTaskLayout(messages, tasks).hidden.size).toBe(0);
  });

  it("matches pending questions strictly by helper runId, never guessing across parallel helpers or routines", () => {
    const messages = [
      msg("m1", "user", [{ kind: "text", text: "Check both sites" }], { runId: "parent-run" }),
      msg(
        "m2",
        "bot",
        [
          {
            kind: "subagent",
            agentId: "a1",
            name: "First",
            task: "Check A",
            status: "running",
            runId: "helper-run-1",
            requestMessageId: "m1",
          },
        ],
        { botId: "bot-1" },
      ),
      msg(
        "m3",
        "bot",
        [
          {
            kind: "subagent",
            agentId: "a2",
            name: "Second",
            task: "Check B",
            status: "running",
            runId: "helper-run-2",
            requestMessageId: "m1",
          },
        ],
        { botId: "bot-1" },
      ),
      // Question from helper-run-2
      msg("m4", "bot", [{ kind: "ask", text: "Which region for B?", status: "pending" }], {
        botId: "bot-1",
        runId: "helper-run-2",
        createdAt: "2026-12-10T10:02:00.000Z",
      }),
      // Unrelated routine question from the same bot
      msg("m5", "bot", [{ kind: "ask", text: "Approve daily digest?", status: "pending" }], {
        botId: "bot-1",
        runId: "routine-run-9",
        createdAt: "2026-12-10T10:03:00.000Z",
      }),
    ];

    const tasks = collectTaskThreads(messages);
    expect(tasks).toHaveLength(2);
    expect(tasks[0]?.ask).toBeUndefined();
    expect(tasks[1]?.ask?.id).toBe("m4");
    expect(taskDisplayState(tasks[0]!, new Set())).toBe("working");
    expect(taskDisplayState(tasks[1]!, new Set())).toBe("input");
    expect(needsYouCount(tasks, new Set())).toBe(1);
  });

  it("uses requestMessageId instead of guessing an intervening user message as root", () => {
    const messages = [
      msg("m1", "user", [{ kind: "text", text: "Original request" }], { runId: "parent-run" }),
      msg("m2", "user", [{ kind: "text", text: "Unrelated chat message" }], { runId: "other-run" }),
      msg(
        "m3",
        "bot",
        [
          {
            kind: "subagent",
            agentId: "a1",
            name: "Research",
            task: "Find venues",
            status: "running",
            runId: "helper-run-1",
            requestMessageId: "m1",
          },
        ],
        { botId: "bot-1" },
      ),
      // Legacy card without requestMessageId or matching runId does not guess m2 either
      msg(
        "m4",
        "bot",
        [{ kind: "subagent", agentId: "legacy", name: "Old", task: "Old work", status: "running" }],
        { botId: "bot-1" },
      ),
    ];

    const tasks = collectTaskThreads(messages);
    expect(tasks[0]?.root?.id).toBe("m1");
    expect(tasks[1]?.root).toBeUndefined();
  });

  it("uses completedAt for settlement timestamps and filesMessageId for deliverables", () => {
    const messages = [
      msg(
        "m1",
        "bot",
        [
          {
            kind: "subagent",
            agentId: "a1",
            name: "Report",
            task: "Build report",
            status: "completed",
            result: "Attached report.",
            completedAt: "2026-12-10T10:15:00.000Z",
            filesMessageId: "m2",
          },
        ],
        { botId: "bot-1", createdAt: "2026-12-10T10:00:00.000Z" },
      ),
      msg(
        "m2",
        "bot",
        [
          {
            kind: "file",
            artifactId: "art-1",
            name: "report.pdf",
            mimeType: "application/pdf",
            size: 42,
          },
          { kind: "chart", name: "Trend", data: [], spec: {} },
          { kind: "products", items: [] },
        ],
        { botId: "bot-1", createdAt: "2026-12-10T10:15:00.000Z" },
      ),
      // Unrelated file later in chat is never pulled into this task
      msg(
        "m3",
        "bot",
        [
          {
            kind: "file",
            artifactId: "art-2",
            name: "other.pdf",
            mimeType: "application/pdf",
            size: 99,
          },
        ],
        { botId: "bot-1", createdAt: "2026-12-10T10:20:00.000Z" },
      ),
    ];

    const [task] = collectTaskThreads(messages);
    expect(task?.settledAt).toBe("2026-12-10T10:15:00.000Z");
    expect(task?.updatedAt).toBe("2026-12-10T10:15:00.000Z");
    expect(task?.outputs.map((o) => o.kind)).toEqual(["file", "chart", "products"]);
    expect(task?.outputs[0]).toMatchObject({ artifactId: "art-1" });
  });

  it("clusters tasks by starting request, hides stopped and secondary cards, and keeps bot replies visible", () => {
    const messages = [
      msg("m1", "user", [{ kind: "text", text: "Compare 3 options" }], { runId: "r1" }),
      msg("m2", "bot", [
        {
          kind: "subagent",
          agentId: "a1",
          name: "One",
          task: "1",
          status: "completed",
          result: "ok",
          requestMessageId: "m1",
        },
      ]),
      msg("m3", "bot", [
        {
          kind: "subagent",
          agentId: "a2",
          name: "Two",
          task: "2",
          status: "running",
          requestMessageId: "m1",
        },
      ]),
      msg("m4", "bot", [
        {
          kind: "subagent",
          agentId: "a3",
          name: "Stopped",
          task: "3",
          status: "failed",
          result: "stopped",
          requestMessageId: "m1",
        },
      ]),
      msg("m5", "bot", [
        { kind: "steps", steps: [{ label: "Searched", count: 1 }] },
        { kind: "text", text: "Here is the reply" },
      ]),
    ];

    const tasks = collectTaskThreads(messages);
    const layout = chatTaskLayout(messages, tasks);
    expect(layout.byRequest.get("m1")?.map((t) => t.block.agentId)).toEqual(["a1", "a2"]);
    expect(layout.hidden.has("m2")).toBe(true);
    expect(layout.hidden.has("m3")).toBe(true);
    expect(layout.hidden.has("m4")).toBe(true);
    expect(layout.hidden.has("m5")).toBe(false);

    const folded = new Map<string, readonly ThreadMessage[]>([
      ["m1", [messages[2]!, messages[4]!]],
    ]);
    const filtered = withoutTaskMessages({ messages, folded }, layout.hidden);
    expect(filtered.messages.map((m) => m.id)).toEqual(["m1", "m5"]);
    expect(filtered.folded.get("m1")?.map((m) => m.id)).toEqual(["m5"]);
  });

  it("parses progress lines and nested notes into task steps", () => {
    const steps = taskSteps({
      kind: "subagent",
      agentId: "a1",
      name: "Work",
      task: "Do work",
      status: "running",
      progress: "- Gather data\n  checked 3 sources\n- Draft summary",
    });
    expect(steps).toEqual([
      { text: "Gather data", state: "done", note: "checked 3 sources" },
      { text: "Draft summary", state: "current" },
    ]);
  });
});
