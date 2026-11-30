import { describe, expect, it } from "vitest";
import {
  answerableAskMessageIds,
  answerableComputerMessageIds,
  dismissableAskMessageIds,
  resolveAskChoice,
  selectedAskActionLabel,
} from "./answerable-ask.js";

describe("answerableAskMessageIds", () => {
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

describe("answerableComputerMessageIds", () => {
  const pendingTakeover = { kind: "computer", state: "Needs you", text: "Sign in to Example" };

  it("offers a pending takeover card only to the user of its waiting run", () => {
    const snapshot = {
      activeRuns: [
        { id: "mine", status: "waiting_takeover", userId: "me" },
        { id: "theirs", status: "waiting_takeover", userId: "them" },
        { id: "busy", status: "running", userId: "me" },
      ],
      messages: [
        { id: "card-mine", runId: "mine", blocks: [pendingTakeover] },
        { id: "card-theirs", runId: "theirs", blocks: [pendingTakeover] },
        { id: "card-busy", runId: "busy", blocks: [pendingTakeover] },
      ],
    };
    expect(answerableComputerMessageIds(snapshot, "me")).toEqual(new Set(["card-mine"]));
    expect(answerableComputerMessageIds(snapshot, "them")).toEqual(new Set(["card-theirs"]));
    // Answering follows the same owner rule the API enforces on Skip and I'm done.
    expect(answerableComputerMessageIds(snapshot, "me").has("card-theirs")).toBe(false);
  });

  it.each([
    ["settled", { kind: "computer", state: "Done", text: "Sign in to Example" }],
    ["skipped", { kind: "computer", state: "Skipped", text: "Sign in to Example" }],
  ] as const)("counts only a pending card, not a %s one", (_, block) => {
    const snapshot = {
      activeRuns: [{ id: "mine", status: "waiting_takeover", userId: "me" }],
      messages: [{ id: "card", runId: "mine", blocks: [block] }],
    };
    expect(answerableComputerMessageIds(snapshot, "me")).toEqual(new Set());
  });

  it("ignores a takeover card whose message carries no run", () => {
    const snapshot = {
      activeRuns: [{ id: "mine", status: "waiting_takeover", userId: "me" }],
      messages: [{ id: "imported", blocks: [pendingTakeover] }],
    };
    expect(answerableComputerMessageIds(snapshot, "me")).toEqual(new Set());
  });

  it("reads the waiting run from a single-run snapshot", () => {
    const snapshot = {
      run: { id: "run-1", status: "waiting_takeover", userId: "me" },
      messages: [{ id: "card", runId: "run-1", blocks: [pendingTakeover] }],
    };
    expect(answerableComputerMessageIds(snapshot, "me")).toEqual(new Set(["card"]));
    expect(answerableComputerMessageIds(snapshot, "member")).toEqual(new Set());
  });

  it("keeps every pending card answerable for a caller without a viewer", () => {
    const snapshot = {
      activeRuns: [
        { id: "own", status: "waiting_takeover", userId: "owner" },
        { id: "peers", status: "waiting_takeover", userId: "member" },
      ],
      messages: [
        { id: "card-own", runId: "own", blocks: [pendingTakeover] },
        { id: "card-peers", runId: "peers", blocks: [pendingTakeover] },
      ],
    };
    expect(answerableComputerMessageIds(snapshot)).toEqual(new Set(["card-own", "card-peers"]));
    expect(answerableComputerMessageIds(null, "owner")).toEqual(new Set());
  });

  it("treats a run without a user as answerable only by no one", () => {
    const snapshot = {
      activeRuns: [{ id: "run-1", status: "waiting_takeover" }],
      messages: [{ id: "card", runId: "run-1", blocks: [pendingTakeover] }],
    };
    expect(answerableComputerMessageIds(snapshot, "owner")).toEqual(new Set());
    expect(answerableComputerMessageIds(snapshot)).toEqual(new Set(["card"]));
  });
});
