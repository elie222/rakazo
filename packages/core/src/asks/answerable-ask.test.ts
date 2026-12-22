import { describe, expect, it } from "vitest";
import {
  answerableAskMessageIds,
  dismissableAskMessageIds,
  pendingAskRequests,
  resolveAskChoice,
  selectedAskActionLabel,
} from "./answerable-ask.js";

describe("pendingAskRequests", () => {
  it("lists only this person's open requests, oldest first, as plain lines", () => {
    const snapshot = {
      activeRuns: [
        { id: "paused", status: "waiting_input", userId: "me" },
        { id: "working", status: "running", userId: "me" },
        { id: "theirs", status: "waiting_input", userId: "them" },
      ],
      messages: [
        { id: "reply", runId: "paused", blocks: [{ kind: "text", text: "Looking." }] },
        {
          id: "address",
          runId: "paused",
          blocks: [{ kind: "ask", status: "pending", text: "Which **delivery address**?" }],
        },
        {
          id: "done",
          runId: "paused",
          blocks: [{ kind: "ask", status: "answered", text: "Which size?" }],
        },
        {
          id: "form",
          runId: "working",
          blocks: [
            { kind: "tool_question", status: "pending", question: { message: "Pick a date" } },
          ],
        },
        {
          id: "other",
          runId: "theirs",
          blocks: [{ kind: "ask", status: "pending", text: "Their question" }],
        },
      ],
    };
    expect(pendingAskRequests(snapshot, "me")).toEqual([
      { messageId: "address", text: "Which delivery address?" },
      { messageId: "form", text: "Pick a date" },
    ]);
    expect(pendingAskRequests(null, "me")).toEqual([]);
  });

  it("lists only the open takeover of a run that paused again, with its reason", () => {
    const snapshot = {
      activeRuns: [{ id: "paused", status: "waiting_takeover", userId: "me" }],
      messages: [
        {
          id: "settled",
          runId: "paused",
          blocks: [{ kind: "computer", state: "Done", text: "Sign in to the shop" }],
        },
        {
          id: "open",
          runId: "paused",
          blocks: [{ kind: "computer", state: "Needs you", text: "Enter the **code** you got" }],
        },
      ],
    };

    expect(pendingAskRequests(snapshot, "me")).toEqual([
      { messageId: "open", text: "Enter the code you got" },
    ]);
  });

  it("keeps a tool question's literal text", () => {
    const snapshot = {
      activeRuns: [{ id: "working", status: "running", userId: "me" }],
      messages: [
        {
          id: "form",
          runId: "working",
          blocks: [
            {
              kind: "tool_question",
              status: "pending",
              question: { message: "Choose <default> or\n  <custom> **now**" },
            },
          ],
        },
      ],
    };

    expect(pendingAskRequests(snapshot, "me")).toEqual([
      { messageId: "form", text: "Choose <default> or <custom> **now**" },
    ]);
  });
});

describe("answerableAskMessageIds", () => {
  it("offers a computer request only to its waiting run's member", () => {
    const snapshot = {
      activeRuns: [
        { id: "mine", status: "waiting_takeover", userId: "me" },
        { id: "theirs", status: "waiting_takeover", userId: "them" },
        { id: "unknown", status: "waiting_takeover" },
        { id: "working", status: "running", userId: "me" },
      ],
      messages: ["mine", "theirs", "unknown", "working"].map((runId) => ({
        id: `${runId}-card`,
        runId,
        blocks: [{ kind: "computer" }],
      })),
    };
    expect(answerableAskMessageIds(snapshot, "me")).toEqual(new Set(["mine-card"]));
    expect(answerableAskMessageIds(snapshot, "them")).toEqual(new Set(["theirs-card"]));
    expect(answerableAskMessageIds(snapshot)).toEqual(new Set());
  });

  it("offers a tool's open question only to the user of its running run", () => {
    const snapshot = {
      activeRuns: [
        { id: "mine", status: "running", userId: "me" },
        { id: "theirs", status: "running", userId: "them" },
      ],
      messages: [
        { id: "open", runId: "mine", blocks: [{ kind: "tool_question", status: "pending" }] },
        { id: "closed", runId: "mine", blocks: [{ kind: "tool_question", status: "expired" }] },
        { id: "other", runId: "theirs", blocks: [{ kind: "tool_question", status: "pending" }] },
      ],
    };
    expect(answerableAskMessageIds(snapshot, "me")).toEqual(new Set(["open"]));
    // A paused run's call is gone, so its question is not answerable.
    expect(
      answerableAskMessageIds(
        { ...snapshot, activeRuns: [{ id: "mine", status: "waiting_input", userId: "me" }] },
        "me",
      ),
    ).toEqual(new Set());
  });

  it("finds a waiting prompt even when a newer group run is active", () => {
    expect(
      answerableAskMessageIds({
        run: { id: "run-newer", status: "running" },
        activeRuns: [
          { id: "run-newer", status: "running" },
          { id: "run-waiting", status: "waiting_input" },
        ],
        messages: [
          {
            id: "ask-1",
            runId: "run-waiting",
            blocks: [{ kind: "ask", status: "pending" }],
          },
        ],
      }),
    ).toEqual(new Set(["ask-1"]));
  });

  it("keeps every pending card answerable after newer work and messages", () => {
    expect(
      answerableAskMessageIds({
        activeRuns: [
          { id: "paused-a", status: "waiting_input" },
          { id: "paused-b", status: "waiting_input" },
          { id: "new", status: "running" },
        ],
        messages: [
          { id: "question", runId: "paused-a", blocks: [{ kind: "ask", status: "pending" }] },
          { id: "approval", runId: "paused-b", blocks: [{ kind: "ask", status: "pending" }] },
          { id: "done", runId: "paused-a", blocks: [{ kind: "ask", status: "answered" }] },
          { id: "new-message", runId: "new", blocks: [{ kind: "text" }] },
        ],
      }),
    ).toEqual(new Set(["question", "approval"]));
  });

  it("ignores answered prompts and prompts from non-waiting runs", () => {
    expect(
      answerableAskMessageIds({
        run: { id: "run-1", status: "running" },
        messages: [{ id: "ask-1", runId: "run-1", blocks: [{ kind: "ask", status: "pending" }] }],
      }),
    ).toEqual(new Set());
    expect(
      answerableAskMessageIds({
        run: { id: "run-1", status: "waiting_input" },
        messages: [{ id: "ask-1", runId: "run-1", blocks: [{ kind: "ask", status: "answered" }] }],
      }),
    ).toEqual(new Set());
  });
});

describe("selectedAskActionLabel", () => {
  it("maps a choice answer id to its user-facing label", () => {
    expect(
      selectedAskActionLabel("choice-2", [
        { id: "choice-1", label: "Berlin" },
        { id: "choice-2", label: "Seoul" },
      ]),
    ).toBe("Seoul");
  });

  it("falls back to the answer when an action is unavailable", () => {
    expect(selectedAskActionLabel("custom", undefined)).toBe("custom");
  });
});

describe("resolveAskChoice", () => {
  const actions = [
    { id: "choice-1", label: "Berlin" },
    { id: "choice-2", label: "Seoul" },
  ];

  it("matches an offered choice by id or label", () => {
    expect(resolveAskChoice("choice-2", actions)).toEqual({ id: "choice-2", label: "Seoul" });
    expect(resolveAskChoice(" seoul ", actions)).toEqual({ id: "choice-2", label: "Seoul" });
  });

  it("leaves unmatched free-text as a custom answer", () => {
    expect(resolveAskChoice("Toronto", actions)).toBeUndefined();
  });
});

describe("dismissableAskMessageIds", () => {
  it.each(["run", "activeRuns"])("uses each message's run from %s", (source) => {
    const run = { id: "run-1", status: "waiting_input", userId: "owner" };
    const snapshot = {
      ...(source === "run"
        ? { run }
        : { activeRuns: [run, { ...run, id: "run-2", userId: "other" }] }),
      messages: [
        {
          id: "secret",
          runId: "run-1",
          blocks: [{ kind: "ask", input: "secret", status: "pending" }],
        },
        {
          id: "login",
          runId: "run-1",
          blocks: [
            {
              kind: "ask",
              input: "secret",
              status: "pending",
              credential: { auth: { type: "login" } },
            },
          ],
        },
        {
          id: "other",
          runId: "run-2",
          blocks: [{ kind: "ask", input: "secret", status: "pending" }],
        },
        {
          id: "answered",
          runId: "run-1",
          blocks: [{ kind: "ask", input: "secret", status: "answered" }],
        },
        { id: "question", runId: "run-1", blocks: [{ kind: "ask", status: "pending" }] },
        {
          id: "approval",
          runId: "run-1",
          blocks: [{ kind: "ask", input: "secret", approvalEffectId: "effect", status: "pending" }],
        },
      ],
    };
    expect(dismissableAskMessageIds(snapshot, "owner")).toEqual(new Set(["secret", "login"]));
    expect(dismissableAskMessageIds(snapshot, "member")).toEqual(new Set());
    expect(dismissableAskMessageIds(snapshot)).toEqual(new Set());
    expect(
      dismissableAskMessageIds(
        { ...snapshot, run: { ...run, userId: undefined }, activeRuns: undefined },
        "owner",
      ),
    ).toEqual(new Set());
    expect(
      dismissableAskMessageIds(
        { ...snapshot, run: { ...run, status: "running" }, activeRuns: undefined },
        "owner",
      ),
    ).toEqual(new Set());
    expect(dismissableAskMessageIds(null, "owner")).toEqual(new Set());
    expect(answerableAskMessageIds(snapshot).has("secret")).toBe(true);
  });
});

it("keeps another member's waiting approval disabled", () => {
  const snapshot = {
    activeRuns: [{ id: "helper", status: "waiting_input", userId: "owner" }],
    messages: [{ id: "approval", runId: "helper", blocks: [{ kind: "ask", status: "pending" }] }],
  };
  expect(answerableAskMessageIds(snapshot, "owner")).toEqual(new Set(["approval"]));
  expect(answerableAskMessageIds(snapshot, "other")).toEqual(new Set());
});
