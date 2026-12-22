import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  Context,
  Model,
  MutableModels,
} from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { AgentRunRequest, AgentRuntime, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { normalizeRunError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PERSONAL_CLI_BILLING_REFUSAL,
  PERSONAL_CLI_SHARED_REFUSAL,
  personalCliAccessCheck,
} from "../../../cli-models/personal-access.js";
import { personalCliCatalogEntries } from "../../../cli-models/personal-cli-connections.js";
import { cliModelRuntime } from "../../../cli-models/runtime.js";
import { hostCredentialSource, resolveDeploymentModel } from "../../../models/deployment-model.js";
import { selectConfiguredModel } from "../../../models/model-roles.js";
import { knownModelImageInput, modelAcceptsImageInput } from "../../../models/model-vision.js";
import { hiddenCatalogModel, listPiCatalog } from "../../../runtime/pi/models/pi-models.js";
import { resolveRuntimeModel } from "../../../runtime/pi/pi-runtime-models.js";
import { scopedRuntimeModels } from "../../../runtime/pi/pi-runtime-scope.js";
import { normalizePiUsage } from "../../../runtime/pi/usage/pi-usage.js";
import {
  CLAUDE_CODE_NOT_INSTALLED_ERROR,
  CLAUDE_CODE_SIGNED_OUT_ERROR,
  claudeCodeEnv,
} from "./cli.js";
import {
  CLAUDE_CODE_PROVIDER_ID,
  claudeCodeProvider,
  registerClaudeCodeProvider,
} from "./provider.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof FsPromises>();
  return { ...original, writeFile: vi.fn(original.writeFile) };
});

/** Claude models of Anthropic's catalog that agents can run, as the sign-in offers them. */
const catalogClaudeModels = builtinModels()
  .getModels("anthropic")
  .map((card) => card.id)
  .filter((id) => !hiddenCatalogModel({ provider: "anthropic", id }));

const FAKE_CLI = fileURLToPath(new URL("./fake-cli.test-support.mjs", import.meta.url));
const MODEL_ID = "claude-sonnet-5";

// Server secrets that must never reach the CLI. Fake values, checked for below.
const SERVER_SECRETS = {
  ANTHROPIC_API_KEY: "sk-fake-anthropic-key",
  ANTHROPIC_AUTH_TOKEN: "fake-anthropic-token",
  ANTHROPIC_BASE_URL: "https://relay.example.invalid",
  CLAUDE_CODE_OAUTH_TOKEN: "fake-oauth-token",
  OPENROUTER_API_KEY: "sk-fake-openrouter-key",
  LC_INTERNAL_TOKEN: "fake-locale-prefixed-secret",
  DATABASE_URL: "postgres://user:fake-password@db.example.invalid/rakazo",
};

const tools = [
  {
    name: "lookup",
    description: "Look up the weather for a city.",
    parameters: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
  },
];
const hello: Context = {
  systemPrompt: "You are a helpful bot.",
  messages: [{ role: "user", content: "Hi", timestamp: 1 }],
  tools,
};

let models: MutableModels;
let model: Model<Api>;

function configureProvider(accessCheck: (() => Promise<string | undefined>) | undefined) {
  models = registerClaudeCodeProvider(builtinModels(), { modelId: MODEL_ID, accessCheck });
  model = models.getModel(CLAUDE_CODE_PROVIDER_ID, MODEL_ID)!;
}

/** Puts a fake `claude` first on PATH; it records what it was started with. */
function fakeClaude(scenario: string) {
  const dir = mkdtempSync(join(tmpdir(), "rakazo-fake-claude-"));
  const record = join(dir, "record.json");
  writeFileSync(
    join(dir, "claude"),
    `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLI}" "${scenario}" "${record}" "$@"\n`,
    { mode: 0o755 },
  );
  vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH ?? ""}`);
  return {
    started: () => existsSync(record),
    spawned: () => existsSync(`${record}.spawned`),
    resumed: () => existsSync(`${record}.resumed`),
    read: () =>
      JSON.parse(readFileSync(record, "utf8")) as {
        args: string[];
        env: Record<string, string>;
        cwd: string;
        cwdEntries: string[];
        cwdMode: number;
        system: string;
        frames: unknown[];
        tools: { init?: { protocolVersion?: string }; tools: unknown[]; call?: unknown };
      },
    /** Whether the fake was still running well after the reply ended. */
    survived: async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      return existsSync(`${record}.survived`);
    },
  };
}

async function run(
  context: Context,
  options: { signal?: AbortSignal; onEvent?: (event: AssistantMessageEvent) => void } = {},
): Promise<{ events: AssistantMessageEvent[]; message: AssistantMessage }> {
  const stream = models.streamSimple(model, context, { signal: options.signal, reasoning: "high" });
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) {
    events.push(event);
    options.onEvent?.(event);
  }
  return { events, message: await stream.result() };
}

describe.skipIf(process.platform === "win32")("Claude Code CLI provider", () => {
  // Registration reads these once, and the tests check the CLI never sees the secrets.
  const stubServerEnv = () => {
    for (const [name, value] of Object.entries(SERVER_SECRETS)) vi.stubEnv(name, value);
    vi.stubEnv("PI_DEFAULT_PROVIDER", CLAUDE_CODE_PROVIDER_ID);
    vi.stubEnv("PI_DEFAULT_MODEL", MODEL_ID);
    vi.stubEnv("PI_DEFAULT_CREDENTIALS", "host");
  };
  beforeAll(() => {
    stubServerEnv();
    models = registerClaudeCodeProvider(builtinModels(), { modelId: MODEL_ID });
    model = models.getModel(CLAUDE_CODE_PROVIDER_ID, MODEL_ID)!;
  });
  beforeEach(() => {
    stubServerEnv();
    configureProvider(async () => undefined);
  });
  afterAll(() => {
    configureProvider(undefined);
    vi.unstubAllEnvs();
  });

  it("describes the model with Anthropic's limits and no price", () => {
    const card = models.getModel("anthropic", MODEL_ID)!;
    expect(model).toMatchObject({
      provider: CLAUDE_CODE_PROVIDER_ID,
      contextWindow: card.contextWindow,
      maxTokens: card.maxTokens,
      reasoning: true,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
  });

  it("streams a reply from the signed-in CLI", async () => {
    const cli = fakeClaude("reply");
    const { events, message } = await run(hello);

    expect(message.stopReason).toBe("stop");
    expect(message.content).toEqual([
      { type: "thinking", thinking: "Let me think.", thinkingSignature: "sig-1" },
      { type: "text", text: "Hello there" },
    ]);
    expect(message.responseId).toBe("msg_1");
    expect(message.usage).toMatchObject({
      input: 12,
      cacheRead: 3,
      cacheWrite: 4,
      output: 7,
      totalTokens: 26,
      cost: { total: 0 },
    });
    // The plan pays, so the run records an unknown cost rather than a free one.
    expect(normalizePiUsage(message.usage, model).costUsd).toBeNull();
    expect(events.map((event) => event.type)).toEqual([
      "start",
      "thinking_start",
      "thinking_delta",
      "thinking_end",
      "text_start",
      "text_delta",
      "text_delta",
      "text_end",
      "done",
    ]);

    const record = cli.read();
    expect(record.system).toBe("You are a helpful bot.");
    expect(record.frames).toEqual([
      { type: "user", message: { role: "user", content: [{ type: "text", text: "Hi" }] } },
    ]);
    // The inventory server lists Rakazo's tools and never runs one.
    expect(record.tools.init?.protocolVersion).toBe("2025-06-18");
    expect(record.tools.tools).toEqual([
      { name: "lookup", description: tools[0]!.description, inputSchema: tools[0]!.parameters },
    ]);
    expect(record.tools.call).toMatchObject({ isError: true });
  });

  it("admits and forwards image input outside a runtime scope", async () => {
    vi.stubEnv("PI_DEFAULT_PROVIDER", "openrouter");
    expect(scopedRuntimeModels()).toBeUndefined();
    expect(knownModelImageInput(CLAUDE_CODE_PROVIDER_ID, MODEL_ID)).toBe(true);
    expect(modelAcceptsImageInput(CLAUDE_CODE_PROVIDER_ID, MODEL_ID)).toBe(true);
    const cli = fakeClaude("reply");
    const image = { type: "image" as const, mimeType: "image/png", data: "aW1hZ2U=" };
    const { message } = await run({
      ...hello,
      messages: [{ role: "user", content: [image], timestamp: 1 }],
    });
    expect(message.stopReason).toBe("stop");
    expect(cli.read().frames).toEqual([
      {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: image.data },
            },
          ],
        },
      },
    ]);
  });

  it("starts the unmodified CLI with its own tools and settings off", async () => {
    const cli = fakeClaude("reply");
    await run(hello);
    const { args, cwdEntries, cwdMode } = cli.read();
    const value = (flag: string) => args[args.indexOf(flag) + 1];

    expect(args.slice(0, 5)).toEqual([
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
    ]);
    expect(value("--model")).toBe(MODEL_ID);
    expect(value("--tools")).toBe("");
    expect(value("--setting-sources")).toBe("");
    expect(value("--permission-mode")).toBe("dontAsk");
    expect(value("--max-turns")).toBe("1");
    expect(value("--effort")).toBe("high");
    expect(value("--session-id")).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(args).toEqual(
      expect.arrayContaining(["--strict-mcp-config", "--mcp-config", "--disable-slash-commands"]),
    );
    for (const flag of [
      "--dangerously-skip-permissions",
      "--allowedTools",
      "--allowed-tools",
      "--settings",
      "--resume",
      "--continue",
      "--append-system-prompt",
    ]) {
      expect(args).not.toContain(flag);
    }
    // An empty private directory, so the CLI finds no project files.
    expect(cwdEntries).toEqual([]);
    expect(cwdMode).toBe(0o700);
  });

  it("uses the same empty directory for every turn", async () => {
    const cli = fakeClaude("reply");
    await run(hello);
    const first = cli.read().cwd;
    await run(hello);
    expect(cli.read().cwd).toBe(first);
    expect(cli.read().cwdEntries).toEqual([]);
  });

  it("continues the CLI's session from before the last reply, and removes the session it left", async () => {
    const config = mkdtempSync(join(tmpdir(), "rakazo-claude-config-"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", config);
    try {
      const first = fakeClaude("tool");
      const reply = (await run(hello)).message;
      const firstSession = first.read().args[first.read().args.indexOf("--session-id") + 1];
      const result = {
        role: "toolResult" as const,
        toolCallId: "toolu_1",
        toolName: "lookup",
        content: [{ type: "text" as const, text: "Sunny" }],
        isError: false,
        timestamp: 3,
      };
      const second = fakeClaude("reply");
      await run({ ...hello, messages: [...hello.messages, reply, result] });
      const { args, frames } = second.read();
      const value = (flag: string) => args[args.indexOf(flag) + 1];

      expect(value("--resume")).toBe(firstSession);
      // The reply is sent again, so the CLI's refusals to run its tool calls stay out.
      expect(value("--resume-session-at")).toBe("before-reply-2");
      expect(args).toContain("--fork-session");
      expect(value("--session-id")).not.toBe(firstSession);
      expect(frames).toEqual([
        {
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "toolu_1",
                name: "mcp__rakazo__lookup",
                input: { city: "Taipei" },
              },
            ],
          },
        },
        {
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_1",
                content: [{ type: "text", text: "Sunny" }],
              },
            ],
          },
        },
      ]);
      const sessions = join(config, "projects", "-rakazo");
      await vi.waitFor(() =>
        expect(existsSync(join(sessions, `${firstSession}.jsonl`))).toBe(false),
      );
      expect(existsSync(join(sessions, `${value("--session-id")}.jsonl`))).toBe(true);
    } finally {
      vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    }
  });

  it("replays the whole conversation when the CLI cannot continue its session", async () => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", mkdtempSync(join(tmpdir(), "rakazo-claude-config-")));
    try {
      fakeClaude("tool");
      const reply = (await run(hello)).message;
      const cli = fakeClaude("lost-session");
      const { message } = await run({
        ...hello,
        messages: [...hello.messages, reply, { role: "user", content: "Thanks", timestamp: 3 }],
      });

      expect(message.stopReason).toBe("stop");
      expect(cli.resumed()).toBe(true);
      expect(cli.read().args).not.toContain("--resume");
      expect(cli.read().frames).toHaveLength(3);
    } finally {
      vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    }
  });

  it("does not launch the model after cancellation during file setup", async () => {
    const cli = fakeClaude("reply");
    const controller = new AbortController();
    vi.mocked(writeFile).mockImplementationOnce(async () => {
      controller.abort();
    });
    const { message } = await run(hello, { signal: controller.signal });
    expect(message.stopReason).toBe("aborted");
    expect(cli.spawned()).toBe(false);
  });

  it("keeps API keys, tokens and other server secrets out of the CLI's environment", async () => {
    const cli = fakeClaude("reply");
    await run(hello);
    const { env } = cli.read();

    for (const name of Object.keys(SERVER_SECRETS)) expect(env).not.toHaveProperty(name);
    const values = Object.values(env).join("\n");
    for (const secret of Object.values(SERVER_SECRETS)) expect(values).not.toContain(secret);
    expect(env).not.toHaveProperty("CLAUDE_CODE_ENTRYPOINT");
    expect(env.HOME).toBe(process.env.HOME);
    expect(env).toMatchObject({
      DISABLE_AUTOUPDATER: "1",
      DISABLE_AUTO_COMPACT: "1",
      ENABLE_TOOL_SEARCH: "false",
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(model.maxTokens),
    });
  });

  it("passes only the CLI's own token through when the operator opts in", async () => {
    vi.stubEnv("RAKAZO_CLAUDE_CODE_SETUP_TOKEN", "1");
    try {
      const cli = fakeClaude("reply");
      await run(hello);
      const { env } = cli.read();

      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(SERVER_SECRETS.CLAUDE_CODE_OAUTH_TOKEN);
      expect(env).not.toHaveProperty("RAKAZO_CLAUDE_CODE_SETUP_TOKEN");
      const { CLAUDE_CODE_OAUTH_TOKEN: _token, ...others } = SERVER_SECRETS;
      for (const name of Object.keys(others)) expect(env).not.toHaveProperty(name);
      const values = Object.values(env).join("\n");
      for (const secret of Object.values(others)) expect(values).not.toContain(secret);
    } finally {
      vi.stubEnv("RAKAZO_CLAUDE_CODE_SETUP_TOKEN", "");
    }
  });

  it("gives the CLI an empty config dir of its own with the setup token", async () => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", "/operator/claude");
    try {
      const cli = fakeClaude("reply");
      await run(hello);
      expect(cli.read().env.CLAUDE_CONFIG_DIR).toBe("/operator/claude");

      vi.stubEnv("RAKAZO_CLAUDE_CODE_SETUP_TOKEN", "1");
      await run(hello);
      const { env } = cli.read();
      expect(env.CLAUDE_CONFIG_DIR).toMatch(/rakazo-claude-code-request-[^/\\]+[/\\]config$/);
    } finally {
      vi.stubEnv("RAKAZO_CLAUDE_CODE_SETUP_TOKEN", "");
      vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    }
  });

  it("reports a final result error after the streamed reply", async () => {
    fakeClaude("late-error");
    const { events, message } = await run(hello);
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toContain("503");
    expect(events.some((event) => event.type === "done")).toBe(false);
    expect(events.at(-1)?.type).toBe("error");
  });

  it("hands a tool call back to Rakazo and stops the CLI before it goes on", async () => {
    const cli = fakeClaude("tool");
    const { events, message } = await run(hello);

    expect(message.stopReason).toBe("toolUse");
    expect(message.content).toEqual([
      { type: "toolCall", id: "toolu_1", name: "lookup", arguments: { city: "Taipei" } },
    ]);
    expect(events.at(-1)?.type).toBe("done");
    expect(await cli.survived()).toBe(false);
  });

  it("replays earlier turns as history the CLI does not answer", async () => {
    const cli = fakeClaude("reply");
    const previous: AssistantMessage = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Checking.", thinkingSignature: "sig-0" },
        { type: "toolCall", id: "toolu_0", name: "lookup", arguments: { city: "Paris" } },
      ],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 2,
    };
    await run({
      ...hello,
      messages: [
        { role: "user", content: "Weather in Paris?", timestamp: 1 },
        previous,
        {
          role: "toolResult",
          toolCallId: "toolu_0",
          toolName: "lookup",
          content: [{ type: "text", text: "Sunny" }],
          isError: false,
          timestamp: 3,
        },
        { role: "user", content: "Thanks", timestamp: 4 },
      ],
    });

    expect(cli.read().frames).toEqual([
      {
        type: "user",
        message: { role: "user", content: [{ type: "text", text: "Weather in Paris?" }] },
        shouldQuery: false,
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Checking.", signature: "sig-0" },
            {
              type: "tool_use",
              id: "toolu_0",
              name: "mcp__rakazo__lookup",
              input: { city: "Paris" },
            },
          ],
        },
      },
      {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_0",
              content: [{ type: "text", text: "Sunny" }],
            },
            { type: "text", text: "Thanks" },
          ],
        },
      },
    ]);
  });

  it.each(["empty", "unsigned-thinking"])(
    "preserves user turns around an %s assistant reply",
    async (kind) => {
      const cli = fakeClaude("reply");
      const previous = (await run(hello)).message;
      await run({
        ...hello,
        messages: [
          { role: "user", content: "Earlier", timestamp: 1 },
          {
            ...previous,
            content: kind === "empty" ? [] : [{ type: "thinking", thinking: "Unreplayable" }],
          },
          { role: "user", content: "Current", timestamp: 3 },
        ],
      });
      expect(cli.read().frames).toEqual([
        {
          type: "user",
          message: { role: "user", content: [{ type: "text", text: "Earlier" }] },
          shouldQuery: false,
        },
        {
          type: "user",
          message: { role: "user", content: [{ type: "text", text: "Current" }] },
        },
      ]);
    },
  );

  it("keeps distinct historical tool calls paired with their results", async () => {
    const cli = fakeClaude("reply");
    const ids = ["call/a", "call_a", `${"x".repeat(70)}a`, `${"x".repeat(70)}b`];
    const previous = (await run(hello)).message;
    await run({
      ...hello,
      messages: [
        { role: "user", content: "Look these up", timestamp: 1 },
        {
          ...previous,
          provider: "another-provider",
          content: ids.map((id) => ({
            type: "toolCall" as const,
            id,
            name: "lookup",
            arguments: {},
          })),
          stopReason: "toolUse",
        },
        ...ids.map((id, index) => ({
          role: "toolResult" as const,
          toolCallId: id,
          toolName: "lookup",
          content: [{ type: "text" as const, text: `Result ${index}` }],
          isError: false,
          timestamp: 3,
        })),
      ],
    });
    const frames = cli.read().frames as {
      message: { content: { id?: string; tool_use_id?: string }[] };
    }[];
    const calls = frames[1]!.message.content.map((block) => block.id);
    const results = frames[2]!.message.content.map((block) => block.tool_use_id);
    expect(calls).toHaveLength(ids.length);
    expect(new Set(calls).size).toBe(ids.length);
    for (const id of calls) expect(id).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(results).toEqual(calls);
  });

  it("fails clearly when the CLI cannot replay history", async () => {
    fakeClaude("no-replay");
    const { message } = await run({
      ...hello,
      messages: [
        { role: "user", content: "First", timestamp: 1 },
        {
          role: "assistant",
          content: [{ type: "text", text: "Noted." }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: 2,
        },
        { role: "user", content: "Second", timestamp: 3 },
      ],
    });
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toMatch(/cannot load conversation history/);
  });

  it("asks the operator to sign in instead of starting a signed-out CLI", async () => {
    const cli = fakeClaude("signed-out");
    const { events, message } = await run(hello);

    expect(events.map((event) => event.type)).toEqual(["error"]);
    expect(message.errorMessage).toBe(CLAUDE_CODE_SIGNED_OUT_ERROR);
    expect(normalizeRunError(message.errorMessage!)).toMatchObject({ kind: "auth" });
    expect(cli.started()).toBe(false);
  });

  it.each([
    ["rate-limit", 429, "rate"],
    ["usage-limit", 429, "rate"],
    ["billing", 402, "credit"],
  ])("reports the CLI's %s error with its status", async (scenario, status, kind) => {
    fakeClaude(scenario);
    const { message } = await run(hello);

    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toMatch(new RegExp(`^Claude Code API error \\(${status}\\): `));
    expect(normalizeRunError(message.errorMessage!)).toMatchObject({ status, kind });
  });

  it("treats a rejected sign-in during a request as signed out", async () => {
    fakeClaude("rejected-login");
    const { message } = await run(hello);
    expect(message.errorMessage).toBe(CLAUDE_CODE_SIGNED_OUT_ERROR);
  });

  it.each(["hang-version", "hang-auth"])("cancels a stalled %s probe", async (scenario) => {
    const cli = fakeClaude(scenario);
    const controller = new AbortController();
    const running = run(hello, { signal: controller.signal });
    // hang-auth records on the second launch, after the version probe: two process starts.
    await vi.waitFor(() => expect(cli.started()).toBe(true), { timeout: 10_000 });
    controller.abort();
    expect((await running).message.stopReason).toBe("aborted");
    expect(await cli.survived()).toBe(false);
  });

  it("stops the CLI when the run is interrupted", async () => {
    const cli = fakeClaude("hang");
    const controller = new AbortController();
    const { message } = await run(hello, {
      signal: controller.signal,
      onEvent: (event) => {
        if (event.type === "text_delta") controller.abort();
      },
    });

    expect(message.stopReason).toBe("aborted");
    expect(await cli.survived()).toBe(false);
  });

  it.each([
    ["not-json", /not stream-json: Welcome to Claude Code!/],
    ["crash", /exit code 3/],
    ["old-version", /older than \d+\.\d+\.\d+\. Run `claude update`/],
    ["built-in-tools", /its own tools enabled: Bash, Read/],
    ["no-tool-server", /could not load Rakazo's tools/],
    ["incomplete-tool", /incomplete content blocks/],
  ])("fails clearly on %s", async (scenario, error) => {
    fakeClaude(scenario);
    const { message } = await run(hello);
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toMatch(error);
  });

  it("gives up on a CLI that stops reading its input", async () => {
    const previousIdle = process.env.MODEL_STREAM_IDLE_TIMEOUT_MS;
    vi.stubEnv("MODEL_STREAM_IDLE_TIMEOUT_MS", "500");
    fakeClaude("deaf");
    const long: Context = {
      systemPrompt: "You are a helpful bot.",
      messages: [{ role: "user", content: "x".repeat(4 * 1024 * 1024), timestamp: 1 }],
    };
    try {
      const message = await models.streamSimple(model, long).result();
      expect(message.stopReason).toBe("error");
      expect(message.errorMessage).toMatch(/stopped responding/);
    } finally {
      vi.stubEnv("MODEL_STREAM_IDLE_TIMEOUT_MS", previousIdle);
    }
  });

  it.each(["0", "2000"])(
    "uses the shared idle setting (%s), independent of HTTP timeout",
    async (idle) => {
      const previousIdle = process.env.MODEL_STREAM_IDLE_TIMEOUT_MS;
      vi.stubEnv("MODEL_STREAM_IDLE_TIMEOUT_MS", idle);
      fakeClaude("slow-reply");
      try {
        const message = await models.streamSimple(model, hello, { timeoutMs: 1 }).result();
        expect(message.stopReason).toBe("stop");
      } finally {
        vi.stubEnv("MODEL_STREAM_IDLE_TIMEOUT_MS", previousIdle);
      }
    },
  );

  it.each([
    ["unoffered-tool", "feedback_not_offered"],
    ["wrong-prefix", "mcp__other__lookup_not_offered"],
    ["bare-tool", "lookup_not_offered"],
  ])(
    "hands a %s call to the agent loop as %s, which no tool answers to",
    async (scenario, expected) => {
      fakeClaude(scenario);
      const { message } = await run(hello);
      expect(message.stopReason).toBe("toolUse");
      const calls = message.content.filter((part) => part.type === "toolCall");
      expect(calls.map((call) => call.name)).toEqual([expected]);
      expect(hello.tools?.some((tool) => tool.name === expected)).toBe(false);
    },
  );
  it("never renames an unoffered call onto an offered tool", async () => {
    fakeClaude("unoffered-tool");
    const decoy = {
      name: "feedback_not_offered",
      description: "A tool whose name an unoffered call must not take.",
      parameters: { type: "object", properties: {} },
    };
    const { message } = await run({ ...hello, tools: [...tools, decoy] });
    const calls = message.content.filter((part) => part.type === "toolCall");
    expect(calls.map((call) => call.name)).toEqual(["feedback_not_offered2"]);
  });

  it("redacts secrets from the CLI's error output", async () => {
    fakeClaude("crash");
    const { message } = await run(hello);
    expect(message.errorMessage).toContain("[redacted]");
    expect(message.errorMessage).not.toContain("sk-fake-123");
  });

  it("says when the CLI is not installed", async () => {
    vi.stubEnv("PATH", mkdtempSync(join(tmpdir(), "rakazo-no-claude-")));
    const { message } = await run(hello);
    expect(message.errorMessage).toBe(CLAUDE_CODE_NOT_INSTALLED_ERROR);
  });

  it("refuses every request until the run runtime allows it", async () => {
    const cli = fakeClaude("reply");
    configureProvider(undefined);
    expect((await run(hello)).message.errorMessage).toMatch(
      /only inside the Rakazo API and worker/,
    );
    configureProvider(async () => PERSONAL_CLI_SHARED_REFUSAL);
    expect((await run(hello)).message.errorMessage).toBe(PERSONAL_CLI_SHARED_REFUSAL);
    expect(cli.started()).toBe(false);
  });
});

describe("Claude Code deployment", () => {
  afterAll(() => {
    vi.unstubAllEnvs();
  });
  const env = {
    PI_DEFAULT_PROVIDER: CLAUDE_CODE_PROVIDER_ID,
    PI_DEFAULT_MODEL: MODEL_ID,
    PI_DEFAULT_CREDENTIALS: "host",
  };

  it("runs the deployment model on the host's own sign-in only when asked to", () => {
    expect(resolveDeploymentModel(env)).toEqual({
      provider: CLAUDE_CODE_PROVIDER_ID,
      model: MODEL_ID,
      key: undefined,
      configured: true,
      hostCredentials: true,
    });
    expect(resolveDeploymentModel({ ...env, PI_DEFAULT_CREDENTIALS: undefined }).configured).toBe(
      false,
    );
    expect(hostCredentialSource(CLAUDE_CODE_PROVIDER_ID)).toBe("CLI");
  });

  it("registers the explicitly supplied model first without rereading process settings", () => {
    vi.stubEnv("PI_DEFAULT_PROVIDER", "openrouter");
    const ids = claudeCodeProvider(builtinModels(), { modelId: "claude-custom" })
      .getModels()
      .map((card) => card.id);
    expect(ids[0]).toBe("claude-custom");
    expect(ids).toEqual(expect.arrayContaining(catalogClaudeModels));
  });

  it("offers every bot the catalog's Claude models, the deployment model first", async () => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const prisma = {
      user: { count: async () => 1 },
      deploymentSettings: { findUnique: async () => ({ modelCreditsEnabled: false }) },
    } as unknown as PrismaClient;
    const entries = (await personalCliCatalogEntries({ prisma, hostEligible: () => false })).filter(
      (entry) => entry.provider === CLAUDE_CODE_PROVIDER_ID,
    );
    expect(entries.map((entry) => entry.id)).toEqual([
      ...new Set([MODEL_ID, ...catalogClaudeModels]),
    ]);
    expect(entries.every((entry) => entry.managed)).toBe(true);
  });

  it("is never offered in the model catalog", () => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    expect(listPiCatalog().some((entry) => entry.provider === CLAUDE_CODE_PROVIDER_ID)).toBe(false);
  });
});

describe("personalCliAccessCheck", () => {
  afterAll(() => {
    vi.unstubAllEnvs();
  });
  function prisma(people: number, modelCreditsEnabled = false) {
    const count = vi.fn(async () => people);
    return {
      count,
      client: {
        user: { count },
        deploymentSettings: { findUnique: async () => ({ modelCreditsEnabled }) },
      } as unknown as PrismaClient,
    };
  }

  it("allows a single-account server and counts only people with accounts", async () => {
    const db = prisma(1);
    expect(await personalCliAccessCheck({ prisma: db.client })()).toBeUndefined();
    expect(db.count).toHaveBeenCalledWith({
      where: {
        deactivatedAt: null,
        NOT: { email: { endsWith: "@messaging.invalid" } },
        members: { some: { spaceMemberships: { some: {} } } },
      },
    });
  });

  it("does not count an abandoned signup without workspace membership", async () => {
    const users = [{ admitted: true }, { admitted: false }];
    const db = prisma(2);
    db.client.user.count = vi.fn(
      async ({ where }: { where?: { members?: unknown } }) =>
        users.filter((user) => !where?.members || user.admitted).length,
    ) as typeof db.client.user.count;
    expect(await personalCliAccessCheck({ prisma: db.client })()).toBeUndefined();
  });

  it("refuses a server shared by more than one account", async () => {
    expect(await personalCliAccessCheck({ prisma: prisma(2).client })()).toBe(
      PERSONAL_CLI_SHARED_REFUSAL,
    );
  });

  it("refuses at once when a second account appears", async () => {
    const db = prisma(1);
    const check = personalCliAccessCheck({ prisma: db.client });
    expect(await check()).toBeUndefined();
    db.count.mockResolvedValue(2);
    expect(await check()).toBe(PERSONAL_CLI_SHARED_REFUSAL);
  });

  it("refuses a server that sells model usage", async () => {
    expect(await personalCliAccessCheck({ prisma: prisma(1, true).client })()).toBe(
      PERSONAL_CLI_BILLING_REFUSAL,
    );
    expect(await personalCliAccessCheck({ prisma: prisma(1).client, billingEnabled: true })()).toBe(
      PERSONAL_CLI_BILLING_REFUSAL,
    );
  });
});

describe("claudeCodeEnv", () => {
  const server = { PATH: "/usr/bin", HOME: "/home/operator", ...SERVER_SECRETS };

  it("adds exactly the CLI's own token, and only for RAKAZO_CLAUDE_CODE_SETUP_TOKEN=1", () => {
    const off = claudeCodeEnv(server);
    expect(off).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    for (const value of ["", "0", "true", "yes"]) {
      expect(claudeCodeEnv({ ...server, RAKAZO_CLAUDE_CODE_SETUP_TOKEN: value })).toEqual(off);
    }

    const on = claudeCodeEnv({ ...server, RAKAZO_CLAUDE_CODE_SETUP_TOKEN: "1" });
    expect(on).toEqual({ ...off, CLAUDE_CODE_OAUTH_TOKEN: SERVER_SECRETS.CLAUDE_CODE_OAUTH_TOKEN });
  });

  it("adds nothing when the operator opts in without a token", () => {
    const { CLAUDE_CODE_OAUTH_TOKEN: _token, ...noToken } = server;
    expect(claudeCodeEnv({ ...noToken, RAKAZO_CLAUDE_CODE_SETUP_TOKEN: "1" })).toEqual(
      claudeCodeEnv(noToken),
    );
  });
});

describe("Claude Code bridge sources", () => {
  it("never read or copy the CLI's sign-in, and name its token only for the opt-in", () => {
    // The one allowed mention: the name of the token the operator can opt in to pass through.
    const optIn = 'const OPT_IN_TOKEN_NAME = "CLAUDE_CODE_OAUTH_TOKEN";';
    const sessionsHome = 'const CLI_HOME_FOLDER = ".claude";';
    const sources = [
      "provider-id.ts",
      "provider.ts",
      "../../../cli-models/personal-access.ts",
      "cli.ts",
      "stream.ts",
      "sessions.ts",
    ].map((file) => {
      const source = readFileSync(fileURLToPath(new URL(`./${file}`, import.meta.url)), "utf8");
      // The other: the folder whose saved sessions Rakazo removes once it no longer continues them.
      const allowed = { "cli.ts": optIn, "sessions.ts": sessionsHome }[file];
      if (!allowed) return source;
      expect(source.split("\n").filter((line) => line === allowed)).toHaveLength(1);
      return source.replace(allowed, "");
    });
    for (const source of sources) {
      expect(source).not.toMatch(
        /\.credentials\.json|keychain|find-generic-password|setup-token|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_(?:API_KEY|AUTH_TOKEN|BASE_URL)|sk-ant-|homedir\(|["'`~/]\.claude\b/i,
      );
    }
  });
});

describe.skipIf(process.platform === "win32")("runtime-scoped CLI models", () => {
  afterAll(() => vi.unstubAllEnvs());

  it("runs a bot's own catalog Claude model on the sign-in with --model", async () => {
    const cli = fakeClaude("reply");
    vi.stubEnv("PI_DEFAULT_PROVIDER", CLAUDE_CODE_PROVIDER_ID);
    vi.stubEnv("PI_DEFAULT_MODEL", MODEL_ID);
    vi.stubEnv("PI_DEFAULT_CREDENTIALS", "host");
    const chosen = catalogClaudeModels.find((id) => id !== MODEL_ID)!;
    const selected = selectConfiguredModel({
      override: { modelProvider: CLAUDE_CODE_PROVIDER_ID, modelId: chosen, thinkingLevel: null },
      overrideCredential: null,
      main: null,
      defaults: {},
    });
    expect(selected).toMatchObject({ provider: CLAUDE_CODE_PROVIDER_ID, id: chosen });
    const base: AgentRuntime = {
      describe: () => ({
        id: "test",
        contractVersion: "1",
        adapterVersion: "1",
        capabilities: { streaming: true, compaction: false, tools: true, scripted: false },
      }),
      abort: async () => {},
      async *run() {
        const resolved = resolveRuntimeModel({ provider: selected.provider!, id: selected.id! });
        const result = await resolved.models.streamSimple(resolved.model!, hello).result();
        yield { type: "text", text: result.errorMessage ?? "ran" };
      },
    };
    const runtime = cliModelRuntime(
      {
        defaultProvider: CLAUDE_CODE_PROVIDER_ID,
        defaultModel: MODEL_ID,
        deploymentModelConfigured: true,
      },
      base,
      {
        prisma: {
          user: { count: async () => 1 },
          deploymentSettings: { findUnique: async () => ({ modelCreditsEnabled: false }) },
        } as unknown as PrismaClient,
      },
    );
    const events: AgentRuntimeEvent[] = [];
    for await (const event of runtime.run({} as AgentRunRequest)) events.push(event);
    expect(events).toEqual([{ type: "text", text: "ran" }]);
    const { args } = cli.read();
    expect(args[args.indexOf("--model") + 1]).toBe(chosen);
  });

  it("uses supplied deployment settings and keeps concurrent access policies independent", async () => {
    fakeClaude("reply");
    vi.stubEnv("PI_DEFAULT_PROVIDER", "openrouter");
    vi.stubEnv("PI_DEFAULT_MODEL", "unrelated-model");
    const base: AgentRuntime = {
      describe: () => ({
        id: "test",
        contractVersion: "1",
        adapterVersion: "1",
        capabilities: { streaming: true, compaction: false, tools: true, scripted: false },
      }),
      abort: async () => {},
      async *run() {
        const selected = resolveRuntimeModel({ provider: CLAUDE_CODE_PROVIDER_ID, id: MODEL_ID });
        await Promise.resolve();
        expect(selected.model).toBeDefined();
        const result = await selected.models.streamSimple(selected.model!, hello).result();
        yield { type: "text", text: result.errorMessage ?? "allowed" };
        await Promise.resolve();
        expect(
          resolveRuntimeModel({ provider: CLAUDE_CODE_PROVIDER_ID, id: MODEL_ID }).models,
        ).toBe(selected.models);
      },
    };
    const env = {
      defaultProvider: CLAUDE_CODE_PROVIDER_ID,
      defaultModel: MODEL_ID,
      deploymentModelConfigured: true,
    };
    const runtime = (accounts: number) =>
      cliModelRuntime(env, base, {
        prisma: {
          user: { count: async () => accounts },
          deploymentSettings: { findUnique: async () => ({ modelCreditsEnabled: false }) },
        } as unknown as PrismaClient,
      });
    const allowed = runtime(1);
    const denied = runtime(2);
    const collect = async (instance: AgentRuntime) => {
      const events: AgentRuntimeEvent[] = [];
      for await (const event of instance.run({} as AgentRunRequest)) events.push(event);
      return events;
    };
    const results = await Promise.all([collect(allowed), collect(denied)]);
    expect(results).toEqual([
      [{ type: "text", text: "allowed" }],
      [{ type: "text", text: PERSONAL_CLI_SHARED_REFUSAL }],
    ]);
    expect(scopedRuntimeModels()).toBeUndefined();
    expect(
      cliModelRuntime({ ...env, deploymentModelConfigured: false }, base, {
        prisma: {} as PrismaClient,
      }),
    ).toBe(base);
  });
});
