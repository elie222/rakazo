import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import type { AgentRunRequest, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { expect, it, vi } from "vitest";
import { createCompatibleTextEgress } from "./compatible-egress.js";
import { createTextRuntime } from "./runtime.js";
import type { NativeTextSessionSnapshot, NativeTextSessionTurn } from "./text-session.js";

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

async function offlineApi(compatible = false, stopRetries = true) {
  const seen: Array<{
    key: string | undefined;
    bearer: string | undefined;
    path: string;
    body: Record<string, unknown>;
  }> = [];
  const server = createServer(async (req, res) => {
    const basePath = compatible ? "/api/anthropic/v1/messages" : "/v1/messages";
    if (req.method !== "POST" || !req.url || req.url.split("?")[0] !== basePath) {
      res.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const key = req.headers["x-api-key"];
    const bearer = req.headers.authorization;
    const parsedBody = JSON.parse(body);
    seen.push({
      key: typeof key === "string" ? key : undefined,
      bearer,
      path: req.url,
      body: parsedBody,
    });
    if (compatible && bearer !== "Bearer fixture-key-standard") {
      const code = bearer === "Bearer fixture-key-overload" ? "1305" : "1309";
      res.writeHead(429, {
        "content-type": "application/json",
        ...(stopRetries ? { "x-should-retry": "false" } : {}),
      });
      res.end(JSON.stringify({ error: { code, message: "synthetic provider denial" } }));
      return;
    }
    const message = {
      id: "msg_fixture",
      type: "message",
      role: "assistant",
      model: compatible ? "glm-5.4" : "claude-sonnet-4-6",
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

it("runs the pinned SDK against an offline API with separate per-run keys and no tools", async () => {
  const { seen, server } = await offlineApi();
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
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 30_000);

it("keeps compatible provider plan denial and overload on the exact Bearer route", async () => {
  const { seen, server } = await offlineApi(true);
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Fixture listener is unavailable");
    const transport: Parameters<typeof createTextRuntime>[0] = (options) => {
      expect(options.env.ANTHROPIC_BASE_URL).toBe("https://api.z.ai/api/anthropic");
      expect(options.env.ANTHROPIC_API_KEY).toBeUndefined();
      return spawn(options.command, options.args, {
        cwd: options.cwd,
        env: {
          HOME: options.cwd,
          CLAUDE_CONFIG_DIR: options.cwd,
          PATH: "/usr/bin:/bin",
          ANTHROPIC_AUTH_TOKEN: options.env.ANTHROPIC_AUTH_TOKEN,
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${addr.port}/api/anthropic`,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_TELEMETRY: "1",
        },
        signal: options.signal,
        stdio: ["pipe", "pipe", "ignore"],
      });
    };
    const start = vi.fn(transport);
    const asCompatible = (id: string): AgentRunRequest => ({
      ...request(id, `fixture-key-${id}`),
      model: {
        provider: "zai",
        id: "glm-5.4",
        connectionId: id,
        apiKey: `fixture-key-${id}`,
        billing: "api_key",
        apiProtocol: "anthropic-messages",
        baseUrl: "https://api.z.ai/api/anthropic",
      },
    });
    const runtime = (connectionId: string) =>
      createTextRuntime(start, undefined, { connectionId, modelId: "glm-5.4" });

    // A valid credential for the same model and endpoint still cannot replace the named pin.
    const standard = asCompatible("standard");
    await expect(collect(runtime("expired").run(standard))).rejects.toThrow("exact compatible");
    await expect(collect(createTextRuntime(start).run(standard))).rejects.toThrow(
      "selected direct",
    );
    const pinned = asCompatible("expired");
    await expect(
      collect(
        runtime("expired").run({
          ...pinned,
          model: { ...pinned.model, baseUrl: "https://api.z.ai/other-path" },
        }),
      ),
    ).rejects.toThrow("exact compatible");
    await expect(
      collect(runtime("expired").run({ ...pinned, fallbackModels: [standard.model] })),
    ).rejects.toThrow("does not resume or switch");
    expect(start).not.toHaveBeenCalled();

    const denied = ["expired", "overload"].map(async (id) => {
      const turn = runtime(id).run(asCompatible(id))[Symbol.asyncIterator]();
      await expect(turn.next()).rejects.toThrow(
        /^The primary runtime failed or timed out\. No other runtime was used\.$/,
      );
    });
    await Promise.all(denied);
    expect(start).toHaveBeenCalledTimes(2);
    expect(seen.map(({ bearer }) => bearer).sort()).toEqual([
      "Bearer fixture-key-expired",
      "Bearer fixture-key-overload",
    ]);

    // Positive control: the alternate credential works only when explicitly selected.
    expect(await collect(runtime("standard").run(standard))).toContainEqual({ type: "done" });
    expect(seen.at(-1)?.bearer).toBe("Bearer fixture-key-standard");
    for (const { key, path, body } of seen) {
      expect(key).toBeUndefined();
      expect(path.split("?")[0]).toBe("/api/anthropic/v1/messages");
      expect(body.model).toBe("glm-5.4");
      expect(body.tools ?? []).toEqual([]);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 30_000);

it("forwards only one request even when the real SDK retries a compatible 429", async () => {
  const { seen, server: provider } = await offlineApi(true, false);
  const upstream = provider.address();
  if (!upstream || typeof upstream === "string") throw new Error("Missing provider fixture");
  const signal = AbortSignal.timeout(15_000);
  const inbound: string[] = [];
  const send = vi.fn<typeof fetch>(async (url, options) => {
    expect(url).toBe("https://api.z.ai/api/anthropic/v1/messages?beta=true");
    expect(options?.redirect).toBe("manual");
    return fetch(`http://127.0.0.1:${upstream.port}/api/anthropic/v1/messages?beta=true`, options);
  });
  const forward = createCompatibleTextEgress(
    { modelId: "glm-5.4", token: "fixture-key-expired", signal },
    send,
  );
  const gateway = createServer(async (req, res) => {
    const path = req.url ?? "";
    inbound.push(path);
    let input = "";
    for await (const chunk of req) input += chunk;
    try {
      const response = await forward({ method: req.method ?? "", path, body: JSON.parse(input) });
      res.writeHead(response.status, { "content-type": "application/json" });
      res.end(await response.text());
    } catch {
      res.writeHead(400, { "content-type": "application/json", "x-should-retry": "false" });
      res.end(JSON.stringify({ error: { message: "Fixture request refused" } }));
    }
  });
  try {
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const address = gateway.address();
    if (!address || typeof address === "string") throw new Error("Missing gateway fixture");
    const runtime = createTextRuntime(
      (options) =>
        spawn(options.command, options.args, {
          cwd: options.cwd,
          env: {
            HOME: options.cwd,
            CLAUDE_CONFIG_DIR: options.cwd,
            PATH: "/usr/bin:/bin",
            ANTHROPIC_AUTH_TOKEN: "fixture-local-only",
            ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}/api/anthropic`,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            DISABLE_TELEMETRY: "1",
          },
          signal: options.signal,
          stdio: ["pipe", "pipe", "ignore"],
        }),
      undefined,
      { connectionId: "expired", modelId: "glm-5.4" },
    );
    const turn = runtime
      .run(
        {
          ...request("retry-expired", "fixture-key-expired"),
          model: {
            provider: "zai",
            id: "glm-5.4",
            connectionId: "expired",
            apiKey: "fixture-key-expired",
            billing: "api_key",
            apiProtocol: "anthropic-messages",
            baseUrl: "https://api.z.ai/api/anthropic",
          },
        },
        {
          signal,
          operationId: "fixture",
          traceId: "fixture",
          spaceId: "fixture",
          userId: "fixture",
        },
      )
      [Symbol.asyncIterator]();
    await expect(turn.next()).rejects.toThrow("No other runtime was used");
    expect(inbound).toEqual(Array(inbound.length).fill("/api/anthropic/v1/messages?beta=true"));
    expect(inbound.length).toBeGreaterThan(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(seen.map(({ bearer }) => bearer)).toEqual(["Bearer fixture-key-expired"]);
  } finally {
    gateway.closeAllConnections();
    provider.closeAllConnections();
    await Promise.all([
      new Promise<void>((resolve) => gateway.close(() => resolve())),
      new Promise<void>((resolve) => provider.close(() => resolve())),
    ]);
  }
}, 20_000);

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
  const spawned: Array<{ cwd: string | undefined; pid: number | undefined }> = [];
  const start: Parameters<typeof createTextRuntime>[0] = (options) => {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: { ...options.env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${addr.port}` },
      signal: options.signal,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const cwd = options.cwd;
    if (dropTranscript && cwd) {
      child.once("exit", () => rmSync(join(cwd, "projects"), { recursive: true, force: true }));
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
  };
  try {
    expect(await collect(createTextRuntime(start, scope).run(first))).toContainEqual({
      type: "done",
    });
    expect(previous).toBeDefined();
    const snapshot = previous!;
    const second = { ...first, prompt: "Recall the checkpoint.", runId: "native-a-next" };
    expect(
      await collect(
        createTextRuntime(start, { ...scope, mode: "resume", previous: snapshot }).run(second),
      ),
    ).toContainEqual({ type: "done" });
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
    // Provider success alone is not a transcript receipt.
    dropTranscript = true;
    await expect(
      collect(
        createTextRuntime(start, { ...scope, mode: "resume", previous: snapshot }).run(second),
      ),
    ).rejects.toThrow("No other runtime was used");
    expect(seen).toHaveLength(4);
    expect(onCandidate).toHaveBeenCalledTimes(3);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 30_000);
