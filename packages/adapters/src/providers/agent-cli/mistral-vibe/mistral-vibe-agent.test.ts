import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hostCredentialSource, resolveDeploymentModel } from "../../../models/deployment-model.js";
import { mistralVibeAgent } from "./mistral-vibe-agent.js";
import { MISTRAL_VIBE_CLI_PROVIDER_ID } from "./provider-id.js";

let operatorHome: string | undefined;

function useTestHome(): string {
  operatorHome = mkdtempSync(join(tmpdir(), "rakazo-mistral-vibe-test-"));
  vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", operatorHome);
  return operatorHome;
}

afterEach(() => {
  vi.unstubAllEnvs();
  if (operatorHome) rmSync(operatorHome, { recursive: true, force: true });
  operatorHome = undefined;
});

describe("mistralVibeAgent", () => {
  it("starts each turn in an isolated home that allows only the tool server's tools", async () => {
    const home = useTestHome();
    const profile = join(home, ".rakazo-mistral-vibe");
    mkdirSync(profile, { mode: 0o700 });
    writeFileSync(
      join(profile, "config.toml"),
      [
        'active_model = "devstral-2"',
        "enable_connectors = true",
        "[[mcp_servers]]",
        'name = "personal"',
        'transport = "stdio"',
        'command = "personal-mcp"',
        "[[providers]]",
        'name = "mistral"',
        'api_base = "https://api.mistral.ai/v1"',
        "",
      ].join("\n"),
    );
    writeFileSync(join(profile, ".env"), "MISTRAL_API_KEY=test-key\n");
    writeFileSync(join(profile, "auth_mechanism.json"), '{"mechanism":"oidc"}\n');
    const files = join(home, "turn");
    mkdirSync(files);

    const launch = await mistralVibeAgent.launch({
      cwd: files,
      files,
      instructions: "You are Pip.",
      toolServer: "rakazo",
      env: { PATH: "/usr/bin" },
    });

    const turnHome = join(files, "vibe-home");
    const agentsHome = join(files, "agents-home");
    expect(launch).toEqual({
      args: [],
      env: {
        PATH: "/usr/bin",
        VIBE_HOME: turnHome,
        AGENTS_HOME: agentsHome,
      },
    });
    expect(readFileSync(join(turnHome, "prompts", "rakazo.md"), "utf8")).toBe("You are Pip.\n");
    expect(parse(readFileSync(join(turnHome, "config.toml"), "utf8"))).toEqual({
      active_model: "devstral-2",
      providers: [{ name: "mistral", api_base: "https://api.mistral.ai/v1" }],
      system_prompt_id: "rakazo",
      include_project_context: false,
      include_commit_signature: false,
      enable_mcp: true,
      enable_connectors: false,
      enable_subagents: false,
      enable_background_processes: false,
      enable_telemetry: false,
      enable_otel: false,
      enable_update_checks: false,
      enable_notifications: false,
      disabled_skills: ["*"],
      disabled_plugins: ["*"],
      default_agent: "default",
      default_approval_policy: "ask",
      enabled_tools: ["rakazo_*"],
      disabled_tools: [],
    });
    expect(readFileSync(join(turnHome, ".env"), "utf8")).toBe("MISTRAL_API_KEY=test-key\n");
    expect(readFileSync(join(turnHome, "auth_mechanism.json"), "utf8")).toBe(
      '{"mechanism":"oidc"}\n',
    );
    expect(realpathSync(readlinkSync(join(turnHome, "logs")))).toBe(
      realpathSync(join(profile, "logs")),
    );
  });

  it("disables all tools when a turn carries no tool server", async () => {
    const home = useTestHome();
    const files = join(home, "probe");
    mkdirSync(files);

    await mistralVibeAgent.launch({
      cwd: files,
      files,
      instructions: "",
      toolServer: "",
      env: {},
    });

    const config = parse(readFileSync(join(files, "vibe-home", "config.toml"), "utf8"));
    expect(config.enabled_tools).toEqual([]);
    expect(config.disabled_tools).toEqual(["*"]);
  });

  it.skipIf(process.platform === "win32")(
    "refuses a profile accessible to other users",
    async () => {
      const home = useTestHome();
      const profile = join(home, ".rakazo-mistral-vibe");
      mkdirSync(profile);
      chmodSync(profile, 0o755);

      await expect(
        mistralVibeAgent.launch({
          cwd: home,
          files: home,
          instructions: "",
          toolServer: "",
          env: {},
        }),
      ).rejects.toThrow("private directory before using Mistral Vibe");
    },
  );

  it("names and extracts tools the way Mistral Vibe reports them", () => {
    expect(mistralVibeAgent.toolCallName("rakazo", "get_weather")).toBe("rakazo_get_weather");
    expect(
      mistralVibeAgent.reportedToolName?.({
        sessionUpdate: "tool_call",
        title: "Weather lookup",
        _meta: { tool_name: "rakazo_get_weather", effect_kind: "tool" },
      }),
    ).toBe("rakazo_get_weather");
    expect(
      mistralVibeAgent.reportedToolName?.({
        sessionUpdate: "tool_call_update",
        title: "done",
        _meta: { tool_name: "rakazo_get_weather" },
      }),
    ).toBe("rakazo_get_weather");
    expect(
      mistralVibeAgent.reportedToolName?.({ sessionUpdate: "tool_call_update", title: "done" }),
    ).toBeUndefined();
    expect(
      mistralVibeAgent.reportedToolName?.({
        sessionUpdate: "tool_call",
        title: "rakazo_get_weather",
      }),
    ).toBe("rakazo_get_weather");
  });

  it("is a deployment model the operator configures with the CLI's own sign-in", () => {
    const model = resolveDeploymentModel({
      PI_DEFAULT_PROVIDER: MISTRAL_VIBE_CLI_PROVIDER_ID,
      PI_DEFAULT_CREDENTIALS: "host",
      PI_DEFAULT_MODEL: "devstral-2",
    });

    expect(model).toMatchObject({ configured: true, hostCredentials: true, key: undefined });
    expect(hostCredentialSource(MISTRAL_VIBE_CLI_PROVIDER_ID)).toBe("CLI");
  });
});
