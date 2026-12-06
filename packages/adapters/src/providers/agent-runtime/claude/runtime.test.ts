import { spawn } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRunRequest, AgentRuntime, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { expect, it, vi } from "vitest";
import { parseModelSecret, serializeModelSecret } from "../../../models/model-secret.js";
import { connectionModelSettings } from "../../../models/model-settings.js";
import { createNativeTextRuntime, createTextRuntime } from "./runtime.js";
import type { NativeTextSessionSnapshot, NativeTextSessionTurn } from "./text-session.js";
import { NATIVE_TEXT_PROJECT } from "./text-session.js";

function request(runId: string, apiKey: string): AgentRunRequest {
  return {
    botId: runId,
    threadId: runId,
    runId,
    prompt: "Current DM",
    instructions: "You are the selected bot.",
    history: [{ role: "assistant", content: "Earlier answer" }],
    tools: [],
    model: { provider: "anthropic", id: "claude-sonnet-4-6", apiKey },
  };
}

async function collect(events: AsyncIterable<AgentRuntimeEvent>) {
  const result = [];
  for await (const event of events) result.push(event);
  return result;
}

type SeenMessage = { key: string | undefined; body: Record<string, unknown> };

async function offlineApi() {
  const seen: SeenMessage[] = [];
  const server = createServer(async (req, res) => {
    if (!req.url?.startsWith("/v1/messages")) {
      res.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const key = req.headers["x-api-key"];
    seen.push({ key: typeof key === "string" ? key : undefined, body: JSON.parse(body) });
    const message = {
      id: "msg_fixture",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-6",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 8, output_tokens: 0 },
    };
    const events = [
      { type: "message_start", message },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Offline reply." },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 4 },
      },
      { type: "message_stop" },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { seen, server };
}

async function withTextRuntimeFixture(
  run: (runtime: AgentRuntime, seen: SeenMessage[]) => Promise<void>,
  useLauncher = false,
) {
  const { seen, server } = await offlineApi();
  let launcherDir: string | undefined;
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Fixture listener is unavailable");
    if (useLauncher) {
      launcherDir = await mkdtemp(join(tmpdir(), "rakazo-offline-launcher-"));
      const launcher = join(launcherDir, "launcher");
      await writeFile(
        launcher,
        `#!/bin/sh\nexport ANTHROPIC_BASE_URL=http://127.0.0.1:${addr.port}\nexec "$@"\n`,
        { mode: 0o700 },
      );
      await run(createNativeTextRuntime(launcher), seen);
      return;
    }
    const runtime = createTextRuntime((options) =>
      spawn(options.command, options.args, {
        cwd: options.cwd,
        env: { ...options.env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${addr.port}` },
        signal: options.signal,
        stdio: ["pipe", "pipe", "pipe"],
      }),
    );
    await run(runtime, seen);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (launcherDir) await rm(launcherDir, { recursive: true, force: true });
  }
}

it("runs the pinned SDK against an offline API with separate per-run keys and no tools", async () => {
  await withTextRuntimeFixture(async (runtime, seen) => {
    const results = await Promise.all([
      collect(runtime.run(request("bot-a", "fixture-key-a"))),
      collect(runtime.run(request("bot-b", "fixture-key-b"))),
    ]);
    expect(seen.map((item) => item.key).sort()).toEqual(["fixture-key-a", "fixture-key-b"]);
    for (const { body } of seen) {
      expect(body.tools ?? []).toEqual([]);
      expect(JSON.stringify(body.messages)).toContain("Earlier answer");
      expect(JSON.stringify(body.messages)).toContain("Current DM");
    }
    for (const result of results) {
      expect(result).toContainEqual({ type: "text", text: "Offline reply." });
      expect(result).toContainEqual(
        expect.objectContaining({ type: "usage", inputTokens: 8, outputTokens: 4 }),
      );
      expect(result.at(-1)).toEqual({ type: "done" });
    }
  });
}, 30_000);

it("records a separate usage call for a recovered invocation of the same run", async () => {
  await withTextRuntimeFixture(async (runtime) => {
    const onUsage = vi.fn();
    const turn = { ...request("recover", "fixture-key"), onUsage };
    const first = (await collect(runtime.run(turn))).find((event) => event.type === "usage");
    const recovered = (await collect(runtime.run(turn))).find((event) => event.type === "usage");
    expect(onUsage).toHaveBeenCalledTimes(2);
    expect(first).toMatchObject({ accounted: true, callId: expect.any(String) });
    expect(recovered).toMatchObject({ accounted: true, callId: expect.any(String) });
    expect(first?.callId).not.toBe(recovered?.callId);
    expect(onUsage).toHaveBeenNthCalledWith(1, expect.objectContaining({ callId: first?.callId }));
    expect(onUsage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ callId: recovered?.callId }),
    );
  });
}, 30_000);

it("preserves a transient database failure from the host usage callback", async () => {
  await withTextRuntimeFixture(async (runtime) => {
    const outage = Object.assign(new Error("synthetic accounting outage"), { code: "P1001" });
    const onUsage = vi.fn().mockRejectedValue(outage);
    const events: AgentRuntimeEvent[] = [];
    await expect(
      (async () => {
        for await (const event of runtime.run({
          ...request("usage-offline", "fixture-key"),
          onUsage,
        }))
          events.push(event);
      })(),
    ).rejects.toBe(outage);
    expect(onUsage).toHaveBeenCalledOnce();
    expect(events.map(({ type }) => type)).toEqual(["text"]);
  });
}, 30_000);

it("does not expose an SDK launcher error disguised as an accounting outage", async () => {
  const start = vi.fn(() => {
    throw Object.assign(new Error("synthetic private SDK detail"), { code: "P1001" });
  });
  await expect(
    collect(createTextRuntime(start).run(request("sdk-error", "fixture-key"))),
  ).rejects.toThrow("The primary runtime failed or timed out. No other runtime was used.");
  expect(start).toHaveBeenCalledOnce();
});

it("sends the selected thinking effort or explicitly disables thinking", async () => {
  await withTextRuntimeFixture(async (runtime, seen) => {
    const low = request("low", "fixture-low");
    const off = request("off", "fixture-off");
    low.model.thinkingLevel = "low";
    off.model.thinkingLevel = "off";
    await Promise.all([collect(runtime.run(low)), collect(runtime.run(off))]);
    const lowBody = seen.find(({ key }) => key === "fixture-low")?.body;
    const offBody = seen.find(({ key }) => key === "fixture-off")?.body;
    expect(lowBody?.thinking).toMatchObject({ type: "adaptive" });
    expect(lowBody?.output_config).toMatchObject({ effort: "low" });
    expect(offBody).toBeDefined();
    if (offBody?.thinking !== undefined)
      expect(offBody.thinking).toMatchObject({ type: "disabled" });
  });
}, 30_000);

it("rejects the unsupported minimal level before starting the native SDK", async () => {
  const start = vi.fn(() => {
    throw new Error("unexpected spawn");
  });
  const turn = request("minimal", "fixture-key");
  turn.model.thinkingLevel = "minimal";
  await expect(collect(createTextRuntime(start).run(turn))).rejects.toThrow(
    "supported thinking level",
  );
  expect(start).not.toHaveBeenCalled();
});

it("does not start a process for an already cancelled run", async () => {
  const controller = new AbortController();
  const start = vi.fn(() => {
    throw new Error("unexpected spawn");
  });
  controller.abort();
  expect(
    await collect(
      createTextRuntime(start).run(request("cancelled", "fixture-key"), {
        signal: controller.signal,
      }),
    ),
  ).toEqual([]);
  expect(start).not.toHaveBeenCalled();
});

it("stops the actual SDK while the upstream request is still open", async () => {
  let sawRequest = false;
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/v1/messages")) {
      sawRequest = true;
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Fixture listener is unavailable");
    const runtime = createTextRuntime((options) =>
      spawn(options.command, options.args, {
        cwd: options.cwd,
        env: { ...options.env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${addr.port}` },
        signal: options.signal,
        stdio: ["pipe", "pipe", "pipe"],
      }),
    );
    const events = collect(runtime.run(request("stopped", "fixture-key")));
    await vi.waitFor(() => expect(sawRequest).toBe(true), 5_000);
    await runtime.abort("stopped");
    await expect(events).resolves.toEqual([]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 15_000);

it("restores an exact native session in a fresh process without replaying app history", async () => {
  const { seen, server } = await offlineApi();
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Fixture listener is unavailable");
  let dropTranscript = false;
  let omitUserText: string | undefined;
  let fixtureSessionId: string | undefined;
  const removedUserRecords: string[] = [];
  const spawned: Array<{ cwd: string | undefined; pid: number | undefined }> = [];
  const start: Parameters<typeof createTextRuntime>[0] = (options, maxTokens) => {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: {
        ...options.env,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${addr.port}`,
        ...(maxTokens !== undefined ? { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxTokens) } : {}),
      },
      signal: options.signal,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const cwd = options.cwd;
    if (dropTranscript && cwd) {
      child.once("exit", () => rmSync(join(cwd, "projects"), { recursive: true, force: true }));
    }
    if (cwd && fixtureSessionId && omitUserText) {
      const path = join(cwd, "projects", NATIVE_TEXT_PROJECT, `${fixtureSessionId}.jsonl`);
      const missing = omitUserText;
      child.once("exit", () => {
        const transcript = readFileSync(path, "utf8");
        const remaining = transcript.split("\n").filter((line) => {
          if (!line || JSON.parse(line).type !== "user" || !line.includes(missing)) return true;
          removedUserRecords.push(missing);
          return false;
        });
        writeFileSync(path, remaining.join("\n"), "utf8");
      });
    }
    spawned.push({ cwd, pid: child.pid });
    return child;
  };
  let previous: NativeTextSessionSnapshot | undefined;
  const onCandidate = vi.fn((snapshot: NativeTextSessionSnapshot) => {
    previous = snapshot;
  });
  const scope = {
    spaceId: "space",
    ownerId: "owner",
    profileRevision: "profile-v1",
    mode: "new" as const,
    onCandidate,
  };
  const first = {
    ...request("native-a", "fixture-key"),
    model: {
      ...request("native-a", "fixture-key").model,
      billing: "api_key" as const,
      connectionId: "shared-fixture",
    },
    prompt: "Synthetic first-turn fact: lavender-checkpoint.",
    onUsage: vi.fn(),
  };
  try {
    const initialEvents = await collect(createTextRuntime(start, scope).run(first));
    expect(initialEvents).toContainEqual({ type: "done" });
    expect(previous).toBeDefined();
    const snapshot = previous!;
    const second = {
      ...first,
      prompt: "Recall the checkpoint.",
      model: { ...first.model, thinkingLevel: "off" as const, maxTokens: 2048 },
    };
    const recoveredEvents = await collect(
      createTextRuntime(start, { ...scope, mode: "resume", previous: snapshot }).run(second),
    );
    expect(recoveredEvents).toContainEqual({ type: "done" });
    const initialUsage = initialEvents.find((event) => event.type === "usage");
    const recoveredUsage = recoveredEvents.find((event) => event.type === "usage");
    expect(initialUsage).toMatchObject({ accounted: true, callId: expect.any(String) });
    expect(recoveredUsage).toMatchObject({ accounted: true, callId: expect.any(String) });
    expect(recoveredUsage?.callId).not.toBe(initialUsage?.callId);
    expect(first.onUsage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ callId: recoveredUsage?.callId }),
    );
    const recoveredBody = seen[1]?.body;
    expect(recoveredBody?.max_tokens).toBe(2048);
    if (recoveredBody?.thinking !== undefined)
      expect(recoveredBody.thinking).toMatchObject({ type: "disabled" });
    expect(previous?.sessionId).toEqual(snapshot.sessionId);
    expect(spawned).toHaveLength(2);
    expect(spawned[0]?.cwd).not.toEqual(spawned[1]?.cwd);
    expect(spawned[0]?.pid).not.toEqual(spawned[1]?.pid);
    expect(JSON.stringify(seen[1]?.body.messages)).toContain("lavender-checkpoint");
    expect(JSON.stringify(seen[1]?.body.messages)).toContain("Recall the checkpoint.");
    expect(JSON.stringify(seen[1]?.body.messages)).not.toContain("Earlier answer");
    expect(seen[1]?.body.tools ?? []).toEqual([]);

    for (const [changedRequest, changedScope] of [
      [{ ...second, botId: "different-bot" }, {}],
      [{ ...second, threadId: "different-thread" }, {}],
      [{ ...second, model: { ...second.model, connectionId: "different-connection" } }, {}],
      [{ ...second, model: { ...second.model, apiKey: "rotated-key" } }, {}],
      [second, { ownerId: "different-owner" }],
      [second, { spaceId: "different-space" }],
      [second, { profileRevision: "changed-profile" }],
    ] satisfies [
      AgentRunRequest,
      Partial<Pick<NativeTextSessionTurn, "ownerId" | "spaceId" | "profileRevision">>,
    ][]) {
      await expect(
        collect(
          createTextRuntime(start, {
            ...scope,
            ...changedScope,
            mode: "resume",
            previous: snapshot,
          }).run(changedRequest),
        ),
      ).rejects.toThrow("No other runtime was used");
    }
    await expect(
      collect(
        createTextRuntime(start, {
          ...scope,
          mode: "resume",
          previous: {
            ...snapshot,
            transcript: snapshot.transcript.slice(0, -1),
          },
        }).run(second),
      ),
    ).rejects.toThrow("No other runtime was used");
    await expect(
      collect(
        createTextRuntime(start, {
          ...scope,
          mode: "resume",
          previous: {
            ...snapshot,
            transcript: snapshot.transcript.replace("lavender-checkpoint", "edited-checkpoint"),
          },
        }).run(second),
      ),
    ).rejects.toThrow("No other runtime was used");
    expect(spawned).toHaveLength(2);
    expect(onCandidate).toHaveBeenCalledTimes(2);
    const sharedBot = {
      ...first,
      botId: "native-b",
      threadId: "native-b",
      runId: "native-b",
      prompt: "Separate bot with the same named account.",
    };
    await collect(createTextRuntime(start, scope).run(sharedBot));
    expect(previous?.sessionId).not.toBe(snapshot.sessionId);
    expect(JSON.stringify(seen[2]?.body.messages)).not.toContain("lavender-checkpoint");
    expect(onCandidate).toHaveBeenCalledTimes(3);
    fixtureSessionId = snapshot.sessionId;
    const rejected: string[] = [];
    for (const missing of ["Recall the checkpoint.", "lavender-checkpoint"]) {
      omitUserText = missing;
      try {
        await collect(
          createTextRuntime(start, { ...scope, mode: "resume", previous: snapshot }).run(second),
        );
      } catch (error) {
        expect(error).toHaveProperty(
          "message",
          expect.stringContaining("No other runtime was used"),
        );
        rejected.push(missing);
      }
    }
    expect(removedUserRecords).toEqual(["Recall the checkpoint.", "lavender-checkpoint"]);
    expect(rejected).toEqual(removedUserRecords);
    expect(onCandidate).toHaveBeenCalledTimes(3);
    omitUserText = undefined;
    const outage = Object.assign(new Error("synthetic resume accounting outage"), {
      code: "P1001",
    });
    const onUsage = vi.fn().mockRejectedValue(outage);
    await expect(
      collect(
        createTextRuntime(start, { ...scope, mode: "resume", previous: snapshot }).run({
          ...second,
          onUsage,
        }),
      ),
    ).rejects.toBe(outage);
    expect(onUsage).toHaveBeenCalledOnce();
    expect(onCandidate).toHaveBeenCalledTimes(3);

    // Provider success alone is not a transcript receipt.
    dropTranscript = true;
    await expect(
      collect(
        createTextRuntime(start, { ...scope, mode: "resume", previous: snapshot }).run(second),
      ),
    ).rejects.toThrow("No other runtime was used");
    expect(seen).toHaveLength(7);
    expect(onCandidate).toHaveBeenCalledTimes(3);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 30_000);

it("applies stored connection and model output limits through the native launcher", async () => {
  await withTextRuntimeFixture(async (runtime, seen) => {
    const connection = request("connection-cap", "fixture-connection");
    const model = request("model-cap", "fixture-model");
    const uncapped = request("unset", "fixture-unset");
    const scoped = (turn: AgentRunRequest, connectionCap?: number, modelCap?: number) => {
      const saved = parseModelSecret(
        serializeModelSecret({
          kind: "api_key",
          key: turn.model.apiKey!,
          maxTokens: connectionCap,
          models: modelCap === undefined ? undefined : { [turn.model.id]: { maxTokens: modelCap } },
        }),
      );
      const { maxTokens } = connectionModelSettings(saved, turn.model.provider, turn.model.id);
      return { ...turn, model: { ...turn.model, maxTokens, thinkingLevel: "low" as const } };
    };
    await Promise.all([
      collect(runtime.run(scoped(connection, 4096))),
      collect(runtime.run(scoped(model, 4096, 2048))),
      collect(runtime.run(scoped(uncapped))),
    ]);
    const body = (key: string) => seen.find((item) => item.key === key)?.body;
    expect(body("fixture-unset")?.max_tokens).toBeGreaterThan(4096);
    expect(body("fixture-connection")?.max_tokens).toBe(4096);
    expect(body("fixture-model")?.max_tokens).toBe(2048);
    expect(body("fixture-model")?.thinking).toMatchObject({ type: "adaptive" });
    expect(body("fixture-model")?.output_config).toMatchObject({ effort: "low" });
  }, true);
}, 30_000);

it("rejects an invalid output cap before starting the native SDK", async () => {
  const start = vi.fn(() => {
    throw new Error("unexpected spawn");
  });
  const turn = request("invalid-limit", "fixture-key");
  turn.model.maxTokens = -1;
  await expect(collect(createTextRuntime(start).run(turn))).rejects.toThrow(
    "valid maximum output token limit",
  );
  expect(start).not.toHaveBeenCalled();
});
