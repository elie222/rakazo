import type { Message } from "@earendil-works/pi-ai";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import { describe, expect, it, vi } from "vitest";
import { internalAgentToolResult } from "../../approvals/approval-effect.js";
import {
  connectedPluginsInstruction,
  runIdentityInstruction,
} from "../../runs/assembly/run-instructions.prompt.js";
import { selectBuiltinToolsForRun } from "../../runs/tools/run-tool-selection.js";
import { keptTurnTranscript, newestHistoryResults } from "../../runs/turn/tool-step-calls.js";
import type { TurnDiagnostic } from "../context/turn-cache.js";
import { turnCacheMiss } from "../context/turn-cache.js";
import { AnthropicCache } from "./anthropic-cache.test-support.js";
import { PiAgentRuntime } from "./pi-runtime.js";
import { HISTORY_ASSISTANT, NO_USAGE, toHistory } from "./pi-runtime-history.js";
import { captureTurnTranscript, readTurnTranscript } from "./pi-runtime-transcript.js";

type Block = { type: string; cache_control?: unknown } & Record<string, unknown>;
type Body = {
  system: Block[];
  tools: Block[];
  messages: Array<{ role: string; content: string | Block[] }>;
};
type Step = string | Array<{ id: string; file: string; viaBridge?: boolean }>;

const sse = (events: Array<Record<string, unknown> & { type: string }>) =>
  new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    {
      headers: { "content-type": "text/event-stream" },
    },
  );

/** One Messages API reply: text that ends the turn, or tool calls made together. */
function reply(step: Step, toolName: string) {
  const blocks =
    typeof step === "string"
      ? [
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: step } },
          { type: "content_block_stop", index: 0 },
        ]
      : step.flatMap(({ id, file, viaBridge }, index) => [
          {
            type: "content_block_start",
            index,
            content_block: {
              type: "tool_use",
              id,
              name: viaBridge ? "use_tool" : toolName,
              input: {},
            },
          },
          {
            type: "content_block_delta",
            index,
            delta: {
              type: "input_json_delta",
              partial_json: JSON.stringify(
                viaBridge ? { name: toolName, arguments: { file } } : { file },
              ),
            },
          },
          { type: "content_block_stop", index },
        ]);
  return sse([
    {
      type: "message_start",
      message: {
        id: "msg",
        type: "message",
        role: "assistant",
        content: [],
        model: "fixture",
        stop_reason: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
    ...blocks,
    {
      type: "message_delta",
      delta: { stop_reason: typeof step === "string" ? "end_turn" : "tool_use" },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ]);
}

/** The request as cached: every block without the marker that says where to cache. */
const content = (messages: Body["messages"]) =>
  JSON.stringify(messages, (key, value) => (key === "cache_control" ? undefined : value));

const marked = (blocks: Block[]) =>
  blocks.flatMap((block, index) => (block.cache_control ? [index] : []));

/** Runs each turn in one thread, giving the next turn the history the app would store. */
async function conversation(
  turns: Array<{
    ask: string;
    steps: Step[];
    delay?: number;
    instructions?: string;
    instructionDigests?: AgentRunRequest["instructionDigests"];
    speaker?: string;
    queuedBefore?: number;
    receipt?: string;
    picture?: "available" | "removed" | "tool";
    secrets?: string[];
    update?: "progress" | "approval" | "outbound";
  }>,
  resultSize = 1,
  cacheCapabilities?: AgentRunRequest["model"]["cacheCapabilities"],
  toolName = "save_note",
) {
  const withBridge = turns.some((t) =>
    t.steps.some((step) => typeof step !== "string" && step.some((c) => c.viaBridge)),
  );
  const bodies: Body[][] = [];
  const diagnostics: TurnDiagnostic[] = [];
  const history: AgentRunRequest["history"] = [];
  for (const [
    turn,
    { ask, steps, delay, instructions, speaker, queuedBefore, update, secrets },
  ] of turns.entries()) {
    if (delay) vi.setSystemTime(Date.now() + delay);
    const position =
      queuedBefore === undefined
        ? history.length
        : history.findIndex((m) => m.turn?.runId === `run-${queuedBefore}`);
    expect(position).toBeGreaterThanOrEqual(0);
    history.splice(position, 0, {
      id: `ask-${turn}`,
      role: "user",
      content: ask,
      speaker,
    });
    const receipt = turns[turn]?.receipt;
    if (receipt)
      history.splice(-1, 0, { id: `receipt-${turn}`, role: "assistant", content: receipt });
    const picture = turns[turn]?.picture;
    const images =
      picture && picture !== "tool"
        ? [
            {
              name: "test.png",
              mimeType: "image/png" as const,
              data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
            },
          ]
        : undefined;
    const sent: Body[] = [];
    const runtime = new PiAgentRuntime({
      onContextDecision: ({ turnReuse }) => {
        if (turnReuse) diagnostics.push(turnReuse);
      },
      modelFetch: async (_input, init) => {
        sent.push(JSON.parse(String(init?.body)));
        return reply(steps[sent.length - 1]!, toolName);
      },
    });
    let transcript: string | undefined;
    for await (const _event of runtime.run(
      {
        contextStrategy: "retrieval",
        botId: "bot",
        threadId: "thread",
        runId: `run-${turn}`,
        sourceMessageId: `ask-${turn}`,
        promptSpeaker: speaker,
        // Notes that change every turn ride on the prompt, as the app's current time does.
        prompt: `${ask}\n\n<current_time>\nTurn ${turn}\n</current_time>`,
        instructionDigests: turns[turn]?.instructionDigests,
        instructions: instructions ?? "Save notes when asked.",
        history: [...history],
        currentTurnImages: images,
        tools: [
          ...(withBridge
            ? [
                {
                  name: "schedule_cancel",
                  description: "Cancel a schedule.",
                  inputSchema: { type: "object" },
                },
              ]
            : []),
          {
            name: toolName,
            description: "Save one note.",
            inputSchema: {
              type: "object",
              properties: { file: { type: "string" } },
              required: ["file"],
            },
          },
        ],
        executeTool: async (_name, args) =>
          picture === "tool"
            ? internalAgentToolResult({
                kind: "agent_tool_result",
                content: [
                  { type: "text", text: "Private screenshot text" },
                  { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
                ],
                details: { ok: true },
              })
            : {
                ok: true,
                saved: String(args.file).repeat(resultSize),
              },
        onTranscript: (value) => {
          transcript = keptTurnTranscript(value, secrets ?? []);
        },
        model: {
          cacheCapabilities,
          provider: "anthropic",
          id: "claude-sonnet-4-5",
          apiKey: "fixture-key",
          contextWindow: 200_000,
          maxTokens: 1024,
        },
      } as AgentRunRequest,
      {
        operationId: "transcript-test",
        traceId: "transcript-test",
        spaceId: "space",
        userId: "user",
        signal: new AbortController().signal,
      },
    )) {
      // exhaust runtime
    }
    expect(sent).toHaveLength(steps.length);
    bodies.push(sent);
    if (picture === "available") history[position]!.images = images;
    if (update)
      history.push({
        id: `update-${turn}`,
        role: update === "outbound" ? "system" : "assistant",
        content: `Update ${turn}`,
        turn: { kind: update, runId: `run-${turn}` },
      });
    history.push({
      turn: { kind: "reply", runId: `run-${turn}` },
      id: `reply-${turn}`,
      role: "assistant",
      content: String(steps.at(-1)),
      ...(transcript ? { transcript } : {}),
    });
  }
  return { bodies, history, diagnostics };
}

describe("Pi turn transcript", () => {
  it("starts each turn's request with the last one of the turn before and its reply", async () => {
    const { bodies } = await conversation([
      {
        ask: "Save a, then b.",
        steps: [[{ id: "toolu_a", file: "a" }], [{ id: "toolu_b", file: "b" }], "Saved a and b."],
      },
      {
        ask: "Save c and d together.",
        steps: [
          [
            { id: "toolu_c", file: "c" },
            { id: "toolu_d", file: "d" },
          ],
          "Saved c and d.",
        ],
      },
      { ask: "Thanks.", steps: ["Any time."] },
    ]);
    for (let turn = 1; turn < bodies.length; turn += 1) {
      const last = bodies[turn - 1]!.at(-1)!;
      const next = bodies[turn]![0]!;
      expect(content(next.messages.slice(0, last.messages.length))).toBe(content(last.messages));
      expect(next.messages[last.messages.length]).toMatchObject({ role: "assistant" });
      expect(content(next.messages.slice(last.messages.length, -1))).toContain(
        turn === 1 ? "Saved a and b." : "Saved c and d.",
      );
      expect(JSON.stringify(next.system)).toBe(JSON.stringify(last.system));
      expect(JSON.stringify(next.tools)).toBe(JSON.stringify(last.tools));
      // Anthropic reads the cache back from the new end, at most 20 blocks before it.
      const lastMessage = next.messages.at(-1)!;
      expect(lastMessage.role).toBe("user");
      expect(marked(lastMessage.content as Block[])).toEqual([
        (lastMessage.content as Block[]).length - 1,
      ]);
      expect(marked(next.system)).toEqual([next.system.length - 1]);
      expect(marked(next.tools)).toEqual([next.tools.length - 1]);
      const added = next.messages
        .slice(last.messages.length)
        .reduce(
          (count, message) => count + (Array.isArray(message.content) ? message.content.length : 1),
          0,
        );
      expect(added).toBeLessThan(20);
    }
  });

  it.each([undefined, "Sam"])(
    "sends identical queued and sequential requests with speaker %s",
    async (speaker) => {
      const turns = Array.from({ length: 16 }, (_, i) => ({
        ask: `Save note ${i}`,
        speaker,
        steps: i % 3 === 1 ? ["Noted."] : [[{ id: `toolu_${i}`, file: "a" }], "Saved."],
        update: (["progress", "approval", "outbound", undefined] as const)[i % 4],
      }));
      const sequential = await conversation(turns, 6000);
      // Four requests arrive together. Each model call sees the replies that
      // finished before it started, but the next replay reads chat arrival order.
      const queued = await conversation(
        turns.map((t, i) => ({
          ...t,
          queuedBefore: i % 4 ? i - (i % 4) : undefined,
        })),
        6000,
      );
      for (const [i, calls] of queued.bodies.entries()) {
        if (i > 0) expect(queued.diagnostics[i]?.reason).toMatch(/^(matched|retained)$/);
        expect(calls, `provider requests for turn ${i}`).toEqual(sequential.bodies[i]);
      }
    },
  );

  it.each(["available", "removed", "tool"] as const)(
    "keeps a queued %s image turn after the reply it saw",
    async (picture) => {
      const turns = [
        { ask: "First", steps: ["Ready."] },
        {
          ask: "Inspect",
          picture,
          steps: picture === "tool" ? [[{ id: "toolu_image", file: "x" }], "Blue."] : ["Blue."],
        },
        { ask: "Next", steps: ["Done."] },
        { ask: "Follow up", steps: ["Ready."] },
      ];
      const sequential = await conversation(turns);
      const queued = await conversation(
        turns.map((turn, i) => (i === 1 || i === 2 ? { ...turn, queuedBefore: 0 } : turn)),
      );
      expect(queued.diagnostics[2]).toMatchObject({ historyPrefix: true, reason: "matched" });
      expect(queued.bodies.slice(2)).toEqual(sequential.bodies.slice(2));
    },
  );

  it("replays a queued request that ran after a later arrival", async () => {
    const turns = [
      { ask: "Save a.", steps: [[{ id: "toolu_a", file: "a" }], "Saved a."] },
      { ask: "What changed?", steps: ["One note."] },
      { ask: "Check my notes.", steps: ["Checked."] },
      { ask: "Continue.", steps: ["Done."] },
    ];
    const sequential = await conversation(turns);
    const queued = await conversation(
      turns.map((turn, i) => (i === 2 ? { ...turn, queuedBefore: 0 } : turn)),
    );
    expect(queued.bodies.at(-1)).toEqual(sequential.bodies.at(-1));
  });

  it("does not move queued input across unrelated messages", async () => {
    const { history } = await conversation([
      { ask: "Save a.", steps: [[{ id: "toolu_a", file: "a" }], "Saved a."] },
      { ask: "What changed?", queuedBefore: 0, steps: ["One note."] },
    ]);
    const replay = (entries: AgentRunRequest["history"]) =>
      toHistory(entries, "", undefined, new Set(["save_note"]));
    const notice = { id: "notice", role: "system" as const, content: "" };
    expect(replay(history.toSpliced(2, 0, notice))).toEqual(replay(history));

    for (const role of ["system", "user", "assistant"] as const) {
      const interrupted = [...history];
      interrupted.splice(2, 0, {
        id: "other",
        role,
        content: "Interruption.",
        ...(role === "assistant" && { turn: { kind: "progress" as const, runId: "unrelated" } }),
      });
      const messages = replay(interrupted);
      expect(messages.map((m) => m.rakazoMessageId)).toEqual([
        "ask-0",
        "ask-1",
        "other",
        "reply-0",
        "reply-1",
      ]);
      expect(JSON.stringify(messages)).not.toContain("toolu_a");
    }
  });

  it("keeps the provider prefix after use_tool runs a directly listed tool", async () => {
    const { bodies, diagnostics } = await conversation([
      { ask: "Save a.", steps: [[{ id: "toolu_a", file: "a", viaBridge: true }], "Saved."] },
      { ask: "What did you save?", steps: ["A."] },
    ]);
    const sent = bodies[0]!.at(-1)!.messages;
    expect(content(sent)).toContain("saved");
    expect(content(bodies[1]![0]!.messages.slice(0, sent.length))).toBe(content(sent));
    expect(diagnostics[1]?.reason).toBe("matched");
  });

  it.each(["available", "removed", "tool"] as const)(
    "reads through the reply before an image (%s) and lowers total input cost",
    async (picture) => {
      const { bodies } = await conversation(
        [
          {
            ask: "Summarize.",
            steps: [[{ id: "toolu_first", file: "a" }], "Summary. ".repeat(1200)],
          },
          {
            ask: "Check this.",
            queuedBefore: 0,
            picture,
            steps: picture === "tool" ? [[{ id: "toolu_shot", file: "x" }], "Blue."] : ["Blue."],
          },
          { ask: "Continue.", steps: ["Done."] },
        ],
        8000,
      );
      // Control uses the SDK's final marker alone. Both runs send exactly the same media.
      function replay(control: boolean) {
        const cache = new AnthropicCache({
          minimum: 1024,
          tokens: (blocks) => Math.ceil(Buffer.byteLength(JSON.stringify(blocks)) / 4),
          rates: { input: 3, read: 0.3, write: 3.75, longWrite: 6 },
        });
        return bodies.flatMap((calls, i) =>
          calls.map((body) => {
            const wire = structuredClone(body);
            if (control) {
              for (const m of wire.messages) {
                if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
                for (const b of m.content) delete b.cache_control;
              }
            }
            return cache.request(wire, i * 60000, "test");
          }),
        );
      }
      const baseline = replay(true);
      const actual = replay(false);
      const follow = actual.at(-1)!;
      expect(follow.read).toBeGreaterThan(baseline.at(-1)!.read + 2000);
      expect(follow.write).toBeLessThan(256);
      expect(follow.uncached).toBe(0);
      const cost = (calls: typeof actual) => calls.reduce((sum, row) => sum + row.cost, 0);
      expect(cost(actual)).toBeLessThan(cost(baseline));
    },
  );
  it.each(["available", "removed"] as const)(
    "verifies history before an image while replaying only available media (%s)",
    async (picture) => {
      const { bodies, history, diagnostics } = await conversation([
        { ask: "Remember this.", steps: [[{ id: "toolu_first", file: "a" }], "Saved."] },
        { ask: "Inspect the picture.", picture, steps: ["Blue."] },
        { ask: "What color?", steps: ["Blue."] },
      ]);
      const original = bodies[1]![0]!.messages;
      const follow = bodies[2]![0]!.messages;
      expect(content(original)).toContain("iVBORw0KGgo=");
      const record = history[3]!.transcript;
      expect(record).toBeDefined();
      expect(record).not.toMatch(/iVBOR|Inspect the picture|Blue/);
      expect(diagnostics.at(-1)).toMatchObject({ historyPrefix: true, reason: "matched" });
      expect(content(follow.slice(0, original.length - 1))).toBe(content(original.slice(0, -1)));
      expect(content(follow).includes("iVBORw0KGgo=")).toBe(picture === "available");
      for (const part of ["Inspect the picture.", "Blue.", "What color?"])
        expect(content(follow)).toContain(part);
    },
  );

  it("keeps tool screenshots out of storage and respects a changed system prompt", async () => {
    const { bodies, history, diagnostics } = await conversation([
      { ask: "Start", steps: ["Ready."] },
      { ask: "Look", picture: "tool", steps: [[{ id: "toolu_shot", file: "x" }], "Finished."] },
      { ask: "Next", instructions: "Use updated settings.", steps: ["Done."] },
    ]);
    expect(content(bodies[1]!.at(-1)!.messages)).toContain("iVBORw0KGgo=");
    const record = history[3]!.transcript;
    expect(record).toBeDefined();
    expect(record).not.toMatch(/iVBOR|Private screenshot text|toolu_shot/);
    expect(content(bodies[2]![0]!.messages)).not.toMatch(/iVBOR|Private screenshot text/);
    expect(diagnostics.at(-1)).toMatchObject({
      reason: "digest",
      historyPrefix: true,
      systemChanged: true,
    });
    const segments = [
      {
        steps: [
          { label: "Save", count: 1, tool: "save_note", calls: [{ result: "Authorized summary" }] },
        ],
      },
    ];
    const fallback = [{ ...history[3]!, segments }];
    expect([...newestHistoryResults(fallback)]).toEqual(["Authorized summary"]);
  });

  it("preserves a long prefix renewed by an image after the older request expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const notes = Array.from({ length: 8 }, (_, i) => ({
        ask: `Note ${i}`,
        steps: [[{ id: `toolu_${i}`, file: "a" }], "Saved."],
      }));
      const { bodies, diagnostics } = await conversation(
        [
          ...notes,
          { ask: "Inspect.", picture: "removed", steps: ["Blue."], delay: 240_000 },
          { ask: "Next", steps: ["Done."], delay: 90_000 },
        ],
        9500,
      );
      const prefix = bodies.at(-2)![0]!.messages.slice(0, -1);
      const follow = bodies.at(-1)![0]!.messages;
      expect(diagnostics.at(-1)).toMatchObject({
        historyPrefix: true,
        reason: "retained",
        ageMs: 90_000,
      });
      expect(content(follow.slice(0, prefix.length)) === content(prefix)).toBe(true);
      expect(content(follow)).not.toContain("iVBOR");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps equivalent profiles and plugin lists stable and uses actual changes immediately", async () => {
    const mail = { displayName: "Mail", connectorId: "mail", provider: "example" };
    const tasks = { displayName: "Tasks", connectorId: "tasks", provider: "example" };
    const instructions = (name: string, plugins: (typeof mail)[]) =>
      [
        runIdentityInstruction({ name, instructions: "Keep drafts." }, "user"),
        connectedPluginsInstruction(plugins),
      ].join("\n\n");
    const { bodies, diagnostics } = await conversation([
      { ask: "One", steps: ["Done."], instructions: instructions("Ada", [mail, tasks]) },
      { ask: "Two", steps: ["Done."], instructions: instructions(" Ada ", [tasks, mail]) },
      { ask: "Three", steps: ["Done."], instructions: instructions("Bea", [tasks, mail]) },
      { ask: "Four", steps: ["Done."], instructions: instructions("Bea", [tasks]) },
    ]);
    expect(bodies[0]![0]!.system).toEqual(bodies[1]![0]!.system);
    expect(JSON.stringify(bodies[2]![0]!.system)).toContain("Bea");
    expect(JSON.stringify(bodies[3]![0]!.system)).not.toContain("Mail");
    for (const decision of diagnostics.slice(-2))
      expect(decision).toMatchObject({ reason: "digest", systemChanged: true });
  });

  it("distinguishes a replayed transcript without a hint from a rejected transcript", async () => {
    const { diagnostics } = await conversation(
      [
        { ask: "Save.", steps: ["Saved."] },
        { ask: "Check.", steps: ["Checked."] },
      ],
      1,
      { scope: "connection", retentionMode: "none" },
    );
    expect(diagnostics[1]).toMatchObject({ reason: "no-hint", hintMiss: "not-stored" });
  });

  it("logs only the opening decision with measured usage and no prompt or digest", async () => {
    const previous = getLogger();
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    try {
      await conversation([
        {
          ask: "Private fixture",
          steps: [[{ id: "toolu_private", file: "private" }], "Saved."],
          instructionDigests: { directory: "a".repeat(64), group: "c".repeat(64) },
        },
        {
          ask: "Check it",
          steps: ["Done."],
          instructions: "New fixture instructions",
          instructionDigests: { directory: "b".repeat(64), group: "c".repeat(64) },
        },
      ]);
      const events = sink.events.filter((e) => e.message === "model.turn_cache");
      expect(events).toHaveLength(2);
      expect(events[1]).toMatchObject({
        reason: "digest",
        systemChanged: true,
        changedSections: ["directory"],
        hasTranscript: true,
        promptUsage: { uncached: 1 },
      });
      expect(JSON.stringify(events)).not.toMatch(/private|fixture|[a-f0-9]{64}/i);
    } finally {
      installLogger(previous);
    }
  });

  it.each([3, 4])(
    "keeps only recent page state on a warm follow-up after %i snapshots",
    async (count) => {
      const snapshots = Array.from({ length: count }, (_, i) => [
        { id: `toolu_${i}`, file: String(i) },
      ]);
      const { bodies, history, diagnostics } = await conversation(
        [
          { ask: "Inspect the pages.", steps: [...snapshots, "Done."] },
          { ask: "Compare them.", steps: ["Compared."] },
        ],
        4000,
        undefined,
        "browser_snapshot",
      );
      expect(diagnostics).toHaveLength(2);
      expect(diagnostics[1]).toMatchObject(
        count === 3
          ? { reason: "matched" }
          : {
              reason: "digest",
              historyChanged: true,
              latestTurnChanged: true,
              toolsChanged: false,
              systemChanged: false,
              routeChanged: false,
            },
      );
      const sent = bodies[0]!.at(-1)!.messages;
      const followUp = bodies[1]![0]!.messages;
      expect(content(sent)).toContain("0".repeat(4000));
      if (count === 3) {
        expect(content(followUp.slice(0, sent.length))).toBe(content(sent));
      } else {
        expect(content(followUp)).not.toContain("0".repeat(4000));
        for (const page of ["1", "2", "3"]) expect(content(followUp)).toContain(page.repeat(4000));
      }
    },
  );

  it("keeps large results across warm turns until expiry or an instruction change", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const turns = Array.from({ length: 8 }, (_, i) => ({
        ask: `Save note ${i}`,
        steps: [[{ id: `toolu_${i}`, file: "a" }], "Saved."],
        delay: 60_000,
      }));
      const { bodies, diagnostics } = await conversation(
        [...turns, { ask: "Any updates?", steps: ["None."], delay: 300_000 }],
        9500,
      );
      const extendsPrevious = (b: Body[][], i: number) => {
        const prior = b[i - 1]!.at(-1)!.messages;
        return content(b[i]![0]!.messages.slice(0, prior.length)) === content(prior);
      };
      for (let i = 1; i < turns.length; i++) expect(extendsPrevious(bodies, i)).toBe(true);
      expect(extendsPrevious(bodies, turns.length)).toBe(false);
      const changed = await conversation(
        [
          ...turns,
          { ask: "Any updates?", steps: ["None."], instructions: "Use the updated notebook." },
        ],
        9500,
      );
      const expensiveReads = await conversation(
        [...turns, { ask: "Any updates?", steps: ["None."] }],
        9500,
        { scope: "connection", readCostPerMillion: 1, writeCostPerMillion: 1 },
      );
      expect(diagnostics.at(-1)).toMatchObject({ reason: "expired", ageMs: 300_000 });
      const peer = await conversation([
        turns[0]!,
        {
          ask: "Peer message",
          instructions: "Reply to a peer.",
          instructionDigests: { messaging: "a".repeat(64) },
          steps: ["Acknowledged."],
          delay: 240_000,
        },
        {
          ask: "Any updates?",
          steps: ["None."],
          delay: 60_000,
          instructionDigests: { messaging: "b".repeat(64) },
        },
      ]);
      expect(peer.diagnostics.at(-1)).toMatchObject({
        reason: "expired",
        earlierReply: true,
        latestHint: "system",
        changedSections: ["messaging"],
        ageMs: 300_000,
      });
      expect(diagnostics.some((d) => d.reason === "retained")).toBe(true);
      expect(changed.diagnostics.at(-1)).toMatchObject({
        reason: "digest",
        systemChanged: true,
        historyChanged: false,
        latestTurnChanged: false,
        toolsChanged: false,
        routeChanged: false,
      });
      expect(expensiveReads.diagnostics.at(-1)?.reason).toBe("cost");
      expect(extendsPrevious(expensiveReads.bodies, turns.length)).toBe(false);
      expect(extendsPrevious(changed.bodies, turns.length)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips a late-finishing request whose cache expired before a newer one", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // Finish order in history differs from the time each final request was sent.
      const { diagnostics, bodies } = await conversation([
        { ask: "First", steps: ["One"] },
        { ask: "Slow", steps: ["Two"], delay: -300_000 },
        { ask: "Next", steps: ["Three"], delay: 310_000 },
      ]);
      expect(diagnostics.at(-1)).toMatchObject({
        earlierReply: true,
        latestHint: "expired",
        reason: "matched",
        ageMs: 10_000,
      });
      const sent = content(bodies.at(-1)![0]!.messages);
      for (const part of ["First", "One", "Slow", "Two", "Next"]) expect(sent).toContain(part);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])(
    "reuses only verified history after redaction (changed instructions: %s)",
    async (changed) => {
      const turns = Array.from({ length: 7 }, (_, i) => ({
        ask: `Save note ${i}`,
        steps: [[{ id: `toolu_${i}`, file: "a" }], "Saved."],
      }));
      const { bodies, diagnostics } = await conversation(
        [
          ...turns,
          {
            ask: "Save the last note",
            secrets: ["z".repeat(9500)],
            steps: [[{ id: "toolu_final", file: "z" }], "Saved."],
          },
          {
            ask: "Any updates?",
            steps: ["None."],
            instructions: changed ? "Use the updated notebook." : undefined,
          },
        ],
        9500,
      );
      const before = bodies.at(-2)![0]!.messages;
      const after = bodies.at(-1)![0]!.messages;
      expect(content(bodies.at(-2)!.at(-1)!.messages)).toContain("z".repeat(9500));
      expect(content(after)).not.toContain("z".repeat(9500));
      expect(content(after)).toContain("[redacted]");
      expect(diagnostics.at(-1)?.reason).toBe(changed ? "digest" : "partial");
      expect(content(after.slice(0, before.length)) === content(before)).toBe(!changed);
    },
  );

  it.each([undefined, "Delivered to the other bot."])(
    "verifies the last matching prefix across peer replies and receipt %s",
    async (receipt) => {
      const turns = Array.from({ length: 8 }, (_, i) => ({
        ask: `Save note ${i}`,
        steps: [[{ id: `toolu_${i}`, file: "a" }], "Saved."],
      }));
      const { bodies, diagnostics } = await conversation(
        [
          ...turns,
          { ask: "Peer question", steps: ["Peer answer"], instructions: "Respond to a peer." },
          {
            ask: "Second peer question",
            steps: ["Second answer"],
            instructions: "Respond to a peer.",
          },
          { ask: "Back to my notes", steps: ["Done."], receipt },
        ],
        9500,
      );
      const prior = bodies[turns.length - 1]!.at(-1)!.messages;
      const follow = bodies.at(-1)![0]!.messages;
      expect(content(follow.slice(0, prior.length)) === content(prior)).toBe(true);
      const suffix = content(follow.slice(prior.length));
      for (const text of [
        "Peer question",
        "Peer answer",
        "Second peer question",
        "Second answer",
        receipt,
        "Back to my notes",
      ])
        if (text) expect(suffix).toContain(text);
      expect(diagnostics.at(-1)).toMatchObject({ earlierReply: true, reason: "retained" });
    },
  );

  it("extends the cached request after older exchanges fall out of history", async () => {
    const { bodies } = await conversation(
      Array.from({ length: 14 }, (_, i) => ({
        ask: `Save note ${i}: ${"context ".repeat(400)}`,
        steps: [[{ id: `toolu_${i}`, file: "a" }], "Saved."],
      })),
      9500,
    );
    const prior = bodies.at(-2)!.at(-1)!;
    const next = bodies.at(-1)![0]!;
    expect(content(prior.messages)).not.toContain("Save note 0");
    expect(next.system).toEqual(prior.system);
    expect(content(next.messages.slice(0, prior.messages.length))).toBe(content(prior.messages));
  });

  it("reuses a visible-only thread turnCache hint across quiet consecutive user/bot_message turns", async () => {
    const history: AgentRunRequest["history"] = Array.from({ length: 12 }, (_, i) => ({
      id: `prior-${i}`,
      role: "user" as const,
      speaker: "Teammate",
      content: `Update ${i}: ${"status ".repeat(120)}`,
    }));
    let visibleTurnCache: string | undefined;
    const bodies: Body[] = [];
    const diagnostics: TurnDiagnostic[] = [];
    const runQuietTurn = async (id: string, text: string) => {
      history.push({ id, role: "user", speaker: "Teammate", content: text });
      const runtime = new PiAgentRuntime({
        onContextDecision: ({ turnReuse }) => {
          if (turnReuse) diagnostics.push(turnReuse);
        },
        modelFetch: async (_input, init) => {
          bodies.push(JSON.parse(String(init?.body)));
          return reply("Done.", "save_note");
        },
      });
      for await (const _event of runtime.run({
        botId: "bot",
        threadId: "thread-visible",
        runId: `run-${id}`,
        sourceMessageId: id,
        instructions: "Handle peer updates.",
        prompt: `<current_time>2026-12-24T00:00:00Z</current_time>\n${text}`,
        history: [...history],
        tools: [],
        model: {
          provider: "anthropic",
          id: "claude-sonnet-4-5",
          apiKey: "test-key",
          cacheCapabilities: { scope: "account", retentionMs: 300_000, minimumTokens: 1 },
        },
        visibleTurnCache,
        onVisibleTurnCache: (hint) => {
          visibleTurnCache = hint;
        },
      })) {
        // drain
      }
    };

    await runQuietTurn("peer-1", "First peer update");
    expect(visibleTurnCache).toBeDefined();
    // Hint contains only version 2 digest metadata, never message text.
    expect(visibleTurnCache).toContain('"version":2');
    expect(visibleTurnCache).not.toContain("First peer update");
    expect(visibleTurnCache).not.toContain("status status");

    await runQuietTurn("peer-2", "Second peer update");
    expect(diagnostics.at(-1)).toMatchObject({ historyPrefix: true });
    expect(diagnostics.at(-1)?.reason).toMatch(/^(matched|retained)$/);
    // The entire preceding visible history prefix matches (normalizing string vs single text block
    // where markBeforePrompt attached cache_control on Turn 1).
    const normalize = (messages: Body["messages"]) =>
      messages.map((m) => ({
        role: m.role,
        text:
          typeof m.content === "string"
            ? m.content
            : m.content.map((b) => (b.type === "text" ? String(b.text) : "")).join(""),
      }));
    const first = bodies[0]!;
    const second = bodies[1]!;
    expect(normalize(second.messages.slice(0, first.messages.length - 1))).toEqual(
      normalize(first.messages.slice(0, -1)),
    );

    // Editing an earlier visible message invalidates the digest cleanly and reports firstChangedMessage.
    history[0] = { ...history[0]!, content: "[redacted]" };
    await runQuietTurn("peer-3", "Third peer update");
    expect(diagnostics.at(-1)?.reason).toBe("digest");
    expect(diagnostics.at(-1)?.firstChangedMessage).toBe(1);
    expect(content(bodies[2]!.messages)).toContain("[redacted]");
  });

  it("captures visibleTurnCache even when mid-turn system notices ran or messages interleaved", async () => {
    const history: AgentRunRequest["history"] = Array.from({ length: 10 }, (_, i) => ({
      id: `h-${i}`,
      role: i % 2 === 1 ? ("assistant" as const) : ("user" as const),
      ...(i % 2 === 0 ? { speaker: "Teammate" } : {}),
      content: `Turn ${i}: ${"context ".repeat(60)}`,
    }));
    let visibleTurnCache: string | undefined;
    const diagnostics: TurnDiagnostic[] = [];
    const runTurn = async (
      id: string,
      text: string,
      options: {
        withInterleaved?: boolean;
        instructions?: string;
        instructionDigests?: Record<string, string>;
      } = {},
    ) => {
      if (options.withInterleaved) {
        // A message inserted between the last history message (h-9) and this prompt (id)
        // must not shift the inclusive anchor on h-9.
        history.push({ id: `interleaved-${id}`, role: "assistant", content: "Mid-turn status" });
      }
      history.push({ id, role: "user", speaker: "Teammate", content: text });
      const runtime = new PiAgentRuntime({
        onContextDecision: ({ turnReuse }) => {
          if (turnReuse) diagnostics.push(turnReuse);
        },
        modelFetch: async () => reply("Ok.", "save_note"),
      });
      for await (const _event of runtime.run({
        botId: "bot",
        threadId: "thread-interleaved",
        runId: `run-${id}`,
        sourceMessageId: id,
        instructions: options.instructions ?? "Handle peer updates.",
        instructionDigests: options.instructionDigests ?? { identity: "a".repeat(64) },
        prompt: `<current_time>2026-12-25T00:00:00Z</current_time>\n${text}`,
        history: [...history],
        tools: [],
        model: {
          provider: "anthropic",
          id: "claude-sonnet-4-5",
          apiKey: "test-key",
          cacheCapabilities: { scope: "account", retentionMs: 300_000, minimumTokens: 1 },
        },
        visibleTurnCache,
        onVisibleTurnCache: (hint) => {
          visibleTurnCache = hint;
        },
      })) {
        // drain
      }
    };

    // Turn 1 ends with assistant message h-9 as the last history message.
    await runTurn("p-1", "First");
    expect(visibleTurnCache).toContain('"promptId":"h-9"');
    expect(visibleTurnCache).toContain('"inclusive":true');

    // Turn 2 has an interleaved assistant message after h-9, yet still matches h-9's prefix!
    await runTurn("p-2", "Second", { withInterleaved: true });
    expect(diagnostics.at(-1)?.reason).toMatch(/^(matched|retained)$/);

    // Turn 3 changes a system instruction section: even with an unhinted reply after the anchor,
    // no-hint surfaces latestHint and changedSections from the rejected visibleTurnCache hint.
    await runTurn("p-3", "Third", {
      withInterleaved: true,
      instructions: "Handle peer updates with changed guidance.",
      instructionDigests: { identity: "b".repeat(64) },
    });
    expect(diagnostics.at(-1)).toMatchObject({
      reason: "no-hint",
      latestHint: "system",
      changedSections: ["identity"],
    });
  });

  it("keeps queued non-trailing prompts in place for visible-only turns so burst drains stay cache-aligned", async () => {
    const history: AgentRunRequest["history"] = Array.from({ length: 8 }, (_, i) => ({
      id: `h-${i}`,
      role: i % 2 === 1 ? ("assistant" as const) : ("user" as const),
      ...(i % 2 === 0 ? { speaker: "Teammate" } : {}),
      content: `Turn ${i}: ${"context ".repeat(60)}`,
    }));
    // Three peer messages arrive before the bot processes any of them.
    history.push(
      { id: "q-1", role: "user", speaker: "Teammate", content: "Queued first" },
      { id: "q-2", role: "user", speaker: "Teammate", content: "Queued second" },
      { id: "q-3", role: "user", speaker: "Teammate", content: "Queued third" },
    );
    let visibleTurnCache: string | undefined;
    const diagnostics: TurnDiagnostic[] = [];
    const runQueued = async (id: string, text: string, appendReply = true) => {
      const runtime = new PiAgentRuntime({
        onContextDecision: ({ turnReuse }) => {
          if (turnReuse) diagnostics.push(turnReuse);
        },
        modelFetch: async () => reply(`Handled ${id}.`, "save_note"),
      });
      for await (const _event of runtime.run({
        botId: "bot",
        threadId: "thread-queued-burst",
        runId: `run-${id}`,
        sourceMessageId: id,
        instructions: "Handle peer updates.",
        prompt: `<current_time>2026-12-25T00:00:00Z</current_time>\n${text}`,
        history: [...history],
        tools: [],
        model: {
          provider: "anthropic",
          id: "claude-sonnet-4-5",
          apiKey: "test-key",
          cacheCapabilities: { scope: "account", retentionMs: 300_000, minimumTokens: 1 },
        },
        visibleTurnCache,
        onVisibleTurnCache: (hint) => {
          visibleTurnCache = hint;
        },
      })) {
        // drain
      }
      if (appendReply) {
        history.push({ id: `reply-${id}`, role: "assistant", content: `Handled ${id}.` });
      }
    };

    // Quiet burst (no assistant replies saved between queued turns): q-3 stays trailing and
    // carries the inclusive hint saved by q-1/q-2, so q-3 still retains the cached prefix.
    await runQueued("q-1", "Queued first", false);
    await runQueued("q-2", "Queued second", false);
    expect(diagnostics.at(-1)?.reason).toMatch(/^(matched|retained)$/);

    await runQueued("q-3", "Queued third", true);
    expect(diagnostics.at(-1)?.reason).toMatch(/^(matched|retained)$/);
  });

  it("keeps visibleTurnCache warm across bot_message peer intents (request -> status -> question -> result)", async () => {
    const history: AgentRunRequest["history"] = Array.from({ length: 8 }, (_, i) => ({
      id: `h-${i}`,
      role: i % 2 === 1 ? ("assistant" as const) : ("user" as const),
      ...(i % 2 === 0 ? { speaker: "Teammate" } : {}),
      content: `Turn ${i}: ${"context ".repeat(60)}`,
    }));
    const cache = new AnthropicCache({
      minimum: 1024,
      tokens: (blocks) => Math.ceil(Buffer.byteLength(JSON.stringify(blocks)) / 4),
      rates: { input: 3, read: 0.3, write: 3.75, longWrite: 6 },
    });
    let visibleTurnCache: string | undefined;
    const diagnostics: TurnDiagnostic[] = [];
    for (const [step, peerIntent] of (
      ["request", "status", "question", "result"] as const
    ).entries()) {
      const id = `peer-${step}`;
      const text = `Peer ${peerIntent}`;
      history.push({ id, role: "user", speaker: "Teammate", content: text });
      let lastUsage: ReturnType<AnthropicCache["request"]> | undefined;
      const runtime = new PiAgentRuntime({
        onContextDecision: ({ turnReuse }) => {
          if (turnReuse) diagnostics.push(turnReuse);
        },
        modelFetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as Body;
          lastUsage = cache.request(body, step * 10_000, "anthropic");
          return reply(`Ack ${peerIntent}.`, "save_note");
        },
      });
      for await (const _event of runtime.run({
        botId: "bot",
        threadId: "thread-peer-intents",
        runId: `run-${id}`,
        sourceMessageId: id,
        instructions: "Handle peer updates.",
        prompt: `<current_time>2026-12-25T00:00:00Z</current_time>\n${text}`,
        history: [...history],
        tools: selectBuiltinToolsForRun({
          graphicalToolsAllowed: false,
          groupId: null,
          trigger: "bot_message",
          semanticMemoryEnabled: false,
          messagingChannelRun: false,
          onlyRequester: true,
          peerIntent,
        }),
        model: {
          provider: "anthropic",
          id: "claude-sonnet-4-5",
          apiKey: "test-key",
          cacheCapabilities: { scope: "account", retentionMs: 300_000, minimumTokens: 1 },
        },
        visibleTurnCache,
        onVisibleTurnCache: (hint) => {
          visibleTurnCache = hint;
        },
      })) {
        // drain
      }
      history.push({ id: `reply-${id}`, role: "assistant", content: `Ack ${peerIntent}.` });
      if (step > 0) {
        expect(diagnostics.at(-1)?.reason).toMatch(/^(matched|retained)$/);
        expect(lastUsage).toBeDefined();
        expect(lastUsage!.read / lastUsage!.total).toBeGreaterThan(0.8);
      }
    }
  });

  it("replays a turn from its stored reply when the message it answered is gone", async () => {
    const { history } = await conversation([
      { ask: "Save a.", steps: [[{ id: "toolu_a", file: "a" }], "Saved a."] },
    ]);
    const offered = new Set(["save_note"]);
    const whole = toHistory(history, "", undefined, offered);
    expect(JSON.stringify(whole)).toContain("<current_time>");
    const replayed = toHistory(
      history.filter((message) => message.id !== "ask-0"),
      "",
      undefined,
      offered,
    );
    expect(JSON.stringify(replayed)).not.toContain("<current_time>");
    // The prompt is listed under the person's message, not the reply.
    expect(whole[0]).toMatchObject({ role: "user", rakazoMessageId: "ask-0" });
    expect(replayed.at(-1)).toMatchObject({ role: "assistant", content: [{ text: "Saved a." }] });
  });
});

describe("stored turn safety", () => {
  const turn = (tool: string, result: string) =>
    JSON.stringify({
      version: 1,
      represents: ["ask"],
      messages: [
        { role: "user", content: "Check it.", timestamp: 0 },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "call", name: tool, arguments: { token: "abc" } }],
          timestamp: 0,
        },
        {
          role: "toolResult",
          toolCallId: "call",
          toolName: tool,
          content: [{ type: "text", text: result }],
          isError: false,
          timestamp: 0,
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Done." }],
          stopReason: "stop",
          timestamp: 0,
        },
      ],
    });

  it("reports a skipped transcript without exposing tool names or results", () => {
    const previous = getLogger();
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    try {
      expect(keptTurnTranscript(turn("read_secret", "private"), [])).toBeUndefined();
      const skipped = sink.events.filter((e) => e.message === "model.turn_transcript_skipped");
      expect(skipped).toMatchObject([{ reason: "restricted-tool" }]);
      expect(JSON.stringify(skipped)).not.toMatch(/private|read_secret/);
    } finally {
      installLogger(previous);
    }
  });

  it("keeps no turn that read a secret, and cleans credentials out of the rest", () => {
    expect(keptTurnTranscript(turn("read_secret", "value"), [])).toBeUndefined();
    const bridged = turn("use_tool", "value").replace('{"token":"abc"}', '{"name":"list_secrets"}');
    expect(keptTurnTranscript(bridged, [])).toBeUndefined();
    const kept = keptTurnTranscript(turn("fetch_page", '{"api_key":"sk-live-1"}'), []);
    expect(kept).toBeDefined();
    expect(kept).not.toContain("sk-live-1");
    expect(kept).not.toContain('"abc"');

    const secretRequestResult = JSON.stringify({
      status: 200,
      body: JSON.stringify({ deals: 3, key: "k-123", access_token: "tok-new" }),
      truncated: true,
    });
    const keptDirect = keptTurnTranscript(turn("secret_request", secretRequestResult), ["k-123"]);
    expect(keptDirect).toBeDefined();
    expect(keptDirect).toContain("deals");
    expect(keptDirect).not.toContain("k-123");
    expect(keptDirect).not.toContain("tok-new");

    const bridgedSecretRequest = turn("use_tool", secretRequestResult).replace(
      '{"token":"abc"}',
      '{"name":"secret_request","arguments":{"name":"crm"}}',
    );
    expect(keptTurnTranscript(bridgedSecretRequest, ["k-123"])).toBeDefined();

    const replayed = toHistory(
      [
        { id: "ask", role: "user", content: "Check it." },
        { id: "reply", role: "assistant", content: "Done.", transcript: keptDirect },
      ],
      "",
      undefined,
      new Set(["secret_request"]),
    );
    const toolResult = replayed.find((m) => m.role === "toolResult");
    expect(toolResult).toMatchObject({
      role: "toolResult",
      toolName: "secret_request",
    });
    const replayedText =
      toolResult && Array.isArray(toolResult.content) && toolResult.content[0]?.type === "text"
        ? toolResult.content[0].text
        : "";
    expect(JSON.parse((JSON.parse(replayedText) as { body: string }).body)).toEqual({
      deals: 3,
      key: "[redacted]",
      access_token: "[redacted]",
    });
  });

  it("drops reasoning that had to be cleaned, since its signature no longer matches", () => {
    const thought = turn("fetch_page", "Page text").replace(
      '"content":[{"type":"text","text":"Done."}]',
      '"content":[{"type":"thinking","thinking":"key sk-live-1","thinkingSignature":"sig"},{"type":"text","text":"Done."}]',
    );
    const kept = keptTurnTranscript(thought, ["sk-live-1"]);
    expect(kept).toContain("Done.");
    expect(kept).not.toContain("sig");
  });

  it("hands Auto Review and taint the whole results a stored turn replays", () => {
    const history: AgentRunRequest["history"] = [
      {
        id: "reply",
        role: "assistant",
        content: "Done.",
        transcript: turn("fetch_page", "Page text"),
      },
    ];
    expect([...newestHistoryResults(history)]).toEqual(["Page text"]);
  });

  it("preserves a plain prompt across progress without expanding interrupted tool results", () => {
    const recorded = JSON.parse(turn("fetch_page", "Page text"));
    const transcript = JSON.stringify({
      ...recorded,
      messages: [recorded.messages[0], recorded.messages.at(-1)],
      prompt: { at: 0, id: "ask" },
    });
    const history: AgentRunRequest["history"] = [
      { id: "ask", role: "user", content: "Plain request" },
      { id: "progress", role: "assistant", content: "Working." },
      { id: "note", role: "system", content: "Update." },
      { id: "reply", role: "assistant", content: "Done.", transcript },
    ];
    const replay = (entries: AgentRunRequest["history"]) =>
      toHistory(entries, "", undefined, new Set(["fetch_page"]));
    expect(replay(history)).toMatchObject([
      { role: "user", content: "Check it." },
      { role: "assistant", content: [{ text: "Working." }] },
      { role: "user", content: expect.stringContaining("Update.") },
      { role: "assistant", content: [{ text: "Done." }] },
    ]);
    const interrupted = JSON.stringify({ ...recorded, prompt: { at: 0, id: "ask" } });
    expect(
      JSON.stringify(
        replay([...history.slice(0, -1), { ...history[3]!, transcript: interrupted }]),
      ),
    ).not.toContain("Page text");
    expect(Reflect.get(replay(history.slice(1)).at(-1)!, turnCacheMiss)).toBe("history-gap");
  });

  it("keeps unrelated progress outside a tool transcript and repeats no promoted narration", () => {
    const recorded = JSON.parse(turn("fetch_page", "Page text"));
    recorded.messages[1].content.unshift(
      { type: "text", text: "Starting." },
      { type: "text", text: "Working." },
    );
    const replay = (
      runId: string,
      kind: "approval" | "progress" = "progress",
      content = "Starting.\n\nWorking.",
    ) =>
      toHistory(
        [
          { id: "ask", role: "user", content: "Check it." },
          {
            id: "progress",
            role: "assistant",
            content,
            turn: { runId, kind },
          },
          {
            id: "reply",
            role: "assistant",
            content: "Done.",
            turn: { runId: "own", kind: "reply" },
            transcript: JSON.stringify(recorded),
          },
        ],
        "",
        undefined,
        new Set(["fetch_page"]),
      );
    const own = JSON.stringify(replay("own"));
    expect(own).toContain("Page text");
    expect(own.match(/Working\./g)).toHaveLength(1);
    expect(JSON.stringify(replay("own", "approval")).match(/Working\./g)).toHaveLength(2);
    expect(JSON.stringify(replay("own", "progress", "Starting.\n\nNew detail."))).toContain(
      "New detail.",
    );
    const other = JSON.stringify(replay("other"));
    expect(other).toContain("Working.");
    expect(other).not.toContain("Page text");
  });

  it("replays a turn without the usage its own request recorded", () => {
    // Pi estimates the next request from the last recorded usage; a stored turn's usage measured
    // an earlier, possibly much longer, request and left room for a one-token reply.
    const recorded = turn("fetch_page", "Page text").replaceAll(
      '"timestamp":0}',
      '"timestamp":0,"usage":{"input":1,"output":1,"cacheRead":190000,"cacheWrite":1,"totalTokens":190003}}',
    );
    const replayed = toHistory(
      [
        { id: "ask", role: "user", content: "Check it." },
        { id: "reply", role: "assistant", content: "Done.", transcript: recorded },
      ],
      "",
      undefined,
      new Set(["fetch_page"]),
    );
    const replies = replayed.filter((message) => message.role === "assistant");
    expect(replies).toHaveLength(2);
    for (const reply of replies) {
      expect(reply.usage).toMatchObject({
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
      });
    }
  });

  it("replays from the reply when a tool the turn called is no longer offered", () => {
    const history: AgentRunRequest["history"] = [
      { id: "ask", role: "user", content: "Check it." },
      {
        id: "reply",
        role: "assistant",
        content: "Done.",
        transcript: turn("fetch_page", "Page text"),
      },
    ];
    expect(JSON.stringify(toHistory(history, "", undefined, new Set(["fetch_page"])))).toContain(
      "Page text",
    );
    expect(JSON.stringify(toHistory(history, "", undefined, new Set(["other"])))).not.toContain(
      "Page text",
    );
    const bridged = history.map((entry) =>
      entry.transcript
        ? {
            ...entry,
            transcript: entry.transcript
              .replaceAll('"fetch_page"', '"use_tool"')
              .replace('{"token":"abc"}', '{"name":"fetch_page","arguments":{}}'),
          }
        : entry,
    );
    const offered = new Set(["use_tool"]);
    expect(
      JSON.stringify(toHistory(bridged, "", undefined, offered, new Set(["fetch_page"]))),
    ).toContain("Page text");
    const rejected = toHistory(bridged, "", undefined, offered);
    expect(JSON.stringify(rejected)).not.toContain("Page text");
    expect(Reflect.get(rejected.at(-1)!, turnCacheMiss)).toBe("tool-unavailable");
    for (const name of ["use_tool", "find_tool", "read_tool_result", "code_mode", ["fetch_page"]]) {
      const unavailable = bridged.map((entry) => ({
        ...entry,
        transcript: entry.transcript?.replace(
          '"name":"fetch_page"',
          `"name":${JSON.stringify(name)}`,
        ),
      }));
      expect(
        JSON.stringify(toHistory(unavailable, "", undefined, new Set(["use_tool", String(name)]))),
      ).not.toContain("Page text");
    }
  });
});

it("falls back to compact history instead of retaining generated or requested scripts", () => {
  const reply = {
    ...HISTORY_ASSISTANT,
    role: "assistant" as const,
    usage: NO_USAGE,
    stopReason: "stop" as const,
    timestamp: 2,
    content: [{ type: "text" as const, text: "Done" }],
  };
  const prompt = { role: "user" as const, content: "Check", timestamp: 1 };
  expect(captureTurnTranscript([prompt], reply, [])).toBeDefined();
  for (const name of ["code_mode", "read_history"]) {
    const args: Record<string, string | number> =
      name === "code_mode" ? { code: "return 1" } : { scriptIndex: 0 };
    const call = {
      ...reply,
      content: [
        {
          type: "toolCall" as const,
          id: "call",
          name,
          arguments: args,
        },
      ],
    };
    expect(captureTurnTranscript([prompt, call], reply, [])).toBeUndefined();
    const previous = { ...prompt, rakazoMessageId: "previous" };
    const digest = "1".repeat(64);
    const prefix = "2".repeat(64);
    const record = captureTurnTranscript([previous, prompt, call], reply, ["current"], "current", {
      startedAt: 1,
      count: 3,
      digest,
      shortened: [2],
      diagnostics: {
        route: digest,
        system: digest,
        tools: digest,
        history: digest,
        latest: { count: 2, digest, prefix },
      },
    });
    expect(JSON.parse(record!)).toEqual({
      version: 2,
      promptId: "current",
      cache: { startedAt: 1, count: 1, digest: prefix, shortened: [] },
    });
  }
});

it("keeps a turn readable when a tool became available partway through it", () => {
  const assistant = { ...HISTORY_ASSISTANT, role: "assistant" as const, usage: NO_USAGE };
  const sent: Message[] = [
    { role: "user", content: "Check", timestamp: 1 },
    {
      ...assistant,
      stopReason: "toolUse",
      timestamp: 2,
      content: [{ type: "toolCall", id: "call", name: "find_tool", arguments: {} }],
    },
    { role: "system", content: "", timestamp: 3 },
    {
      role: "toolResult",
      toolCallId: "call",
      toolName: "find_tool",
      content: [{ type: "text", text: "Found" }],
      isError: false,
      timestamp: 4,
    },
  ];
  const reply = {
    ...assistant,
    stopReason: "stop" as const,
    timestamp: 5,
    content: [{ type: "text" as const, text: "Done" }],
  };
  const stored = readTurnTranscript(captureTurnTranscript(sent, reply, ["ask"], "ask"));
  expect(stored).toMatchObject({
    prompt: { at: 0, id: "ask" },
    messages: [{ role: "user" }, { role: "assistant" }, { role: "toolResult" }, reply],
  });
});
