import { describe, expect, it } from "vitest";
import { publicTaskView } from "./public-task.js";

const at = new Date("2026-11-25T00:00:00Z");
const later = new Date("2026-11-25T00:05:00Z");
const task = { taskId: "task-1", botId: "bot-1", createdAt: at, updatedAt: at };

describe("publicTaskView", () => {
  it("joins the bot's text replies", () => {
    const view = publicTaskView({ ...task, status: "completed", updatedAt: later }, [
      { id: "m1", blocks: [{ kind: "text", text: "First" }, { kind: "progress" }] },
      { id: "m2", blocks: [{ kind: "text", text: " Second " }] },
    ]);
    expect(view).toMatchObject({
      status: "completed",
      output: "First\n\nSecond",
      question: null,
      error: null,
      updated_at: later.toISOString(),
    });
  });

  it("shows what a waiting task asks", () => {
    const view = publicTaskView({ ...task, status: "waiting_input", updatedAt: at }, [
      { id: "m1", blocks: [{ kind: "ask", text: "Post this reply?", status: "pending" }] },
    ]);
    expect(view).toMatchObject({ status: "needs_input", question: "Post this reply?" });
  });

  it("shows a question's text to review and its options", () => {
    const ask = {
      kind: "ask",
      text: "Which draft should I send?",
      detail: "Draft A is short.\nDraft B is long.",
      actions: [
        { id: "choice-1", label: "Draft A" },
        { id: "choice-2", label: "Draft B" },
      ],
      status: "pending",
    };
    const waiting = { ...task, status: "waiting_input", updatedAt: at };
    expect(publicTaskView(waiting, [{ id: "m1", blocks: [ask] }]).question).toBe(
      "Which draft should I send?\nDraft A is short.\nDraft B is long.\nA. Draft A\nB. Draft B",
    );
    const answered = { ...ask, status: "answered", answer: "choice-1" };
    expect(publicTaskView(waiting, [{ id: "m1", blocks: [answered] }]).question).toBeNull();
    // Only its card can answer these, so their detail and buttons stay in the app.
    for (const guarded of [{ approvalEffectId: "effect-1" }, { input: "secret" }]) {
      const view = publicTaskView(waiting, [{ id: "m1", blocks: [{ ...ask, ...guarded }] }]);
      expect(view.question).toBe("Which draft should I send?");
    }
  });

  it("says why the bot needs the person on the screen", () => {
    const waiting = { ...task, status: "waiting_takeover", updatedAt: at };
    const takeover = { kind: "computer", state: "Needs you", text: "Sign in to the shop." };
    expect(publicTaskView(waiting, [{ id: "m1", blocks: [takeover] }])).toMatchObject({
      status: "needs_input",
      question: "Sign in to the shop.\n(Take over the screen in the app.)",
    });
    const done = { ...takeover, state: "Done" };
    expect(publicTaskView(waiting, [{ id: "m1", blocks: [done] }]).question).toBeNull();
  });

  it("shows an integration's pending question while the run still works", () => {
    const view = publicTaskView({ ...task, status: "running", updatedAt: at }, [
      {
        id: "m1",
        blocks: [
          {
            kind: "tool_question",
            status: "pending",
            expiresAt: "2999-01-01T00:00:00.000Z",
            question: { source: "Calendar", message: "Which calendar?", fields: [] },
          },
        ],
      },
    ]);
    expect(view).toMatchObject({ status: "needs_input", question: "Which calendar?" });
    const expired = publicTaskView({ ...task, status: "running", updatedAt: at }, [
      {
        id: "m1",
        blocks: [
          {
            kind: "tool_question",
            status: "pending",
            expiresAt: "2000-01-01T00:00:00.000Z",
            question: { source: "Calendar", message: "Which calendar?", fields: [] },
          },
        ],
      },
    ]);
    expect(expired).toMatchObject({ status: "working", question: null });
  });

  it("moves updated_at forward when a reply arrives", () => {
    const view = publicTaskView({ ...task, status: "running", updatedAt: at }, [
      { id: "m1", blocks: [{ kind: "text", text: "More" }], createdAt: later },
    ]);
    expect(view.updated_at).toBe(later.toISOString());
  });

  it("reads past a stored block missing its fields", () => {
    const view = publicTaskView({ ...task, status: "completed", updatedAt: at }, [
      { id: "m1", blocks: [{ kind: "text" }, { kind: "text", text: "Kept" }] },
    ]);
    expect(view.output).toBe("Kept");
  });

  it("reads as working before its run starts, and names no internal error when it fails", () => {
    expect(publicTaskView({ ...task, status: "queued" }, []).status).toBe("working");
    expect(publicTaskView({ ...task, status: "failed", updatedAt: at }, []).error).toBe(
      "The bot could not finish this task",
    );
  });
});
