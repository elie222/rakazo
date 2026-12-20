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
import { kimiCodeAgent, kimiToolName } from "./kimi-code-agent.js";
import { KIMI_CODE_CLI_PROVIDER_ID } from "./provider-id.js";

let operatorHome: string | undefined;

function useTestHome(): string {
  operatorHome = mkdtempSync(join(tmpdir(), "rakazo-kimi-code-test-"));
  vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", operatorHome);
  return operatorHome;
}

afterEach(() => {
  vi.unstubAllEnvs();
  if (operatorHome) rmSync(operatorHome, { recursive: true, force: true });
  operatorHome = undefined;
});

describe("kimiCodeAgent", () => {
  it("starts each turn in a home of its own that allows only the tool server's tools", async () => {
    const home = useTestHome();
    const profile = join(home, ".rakazo-kimi-code");
    mkdirSync(profile, { mode: 0o700 });
    writeFileSync(
      join(profile, "config.toml"),
      [
        'default_model = "kimi-code/k3"',
        "[permission]",
        "rules = []",
        '[providers."managed:kimi-code"]',
        'type = "kimi"',
        "[[hooks]]",
        'event = "PreToolUse"',
        'command = "./hook.sh"',
        "",
      ].join("\n"),
    );
    const files = join(home, "turn");
    mkdirSync(files);

    const launch = await kimiCodeAgent.launch({
      cwd: files,
      files,
      instructions: "You are Pip.",
      toolServer: "rakazo",
      env: { PATH: "/usr/bin" },
    });

    const turnHome = join(files, "kimi-home");
    expect(launch).toEqual({
      args: ["acp"],
      env: {
        PATH: "/usr/bin",
        KIMI_CODE_HOME: turnHome,
        KIMI_CODE_NO_AUTO_UPDATE: "1",
        KIMI_DISABLE_TELEMETRY: "1",
      },
    });
    // The agent file replaces Kimi Code's main agent: its body is the whole system prompt.
    expect(readFileSync(join(turnHome, "agents", "agent.md"), "utf8")).toBe(
      [
        "---",
        "name: agent",
        "description: Rakazo bot",
        "override: true",
        'tools: ["mcp__rakazo__*"]',
        "---",
        "You are Pip.",
        "",
      ].join("\n"),
    );
    // The profile's model settings stay; its hooks and rules do not, and only the tool server's
    // tools run without asking.
    expect(parse(readFileSync(join(turnHome, "config.toml"), "utf8"))).toEqual({
      default_model: "kimi-code/k3",
      providers: { "managed:kimi-code": { type: "kimi" } },
      telemetry: false,
      permission: { rules: [{ decision: "allow", pattern: "mcp__rakazo__*" }] },
    });
    // Sign-in and sessions are the profile's, so refreshed tokens and the chat's session persist.
    for (const shared of ["credentials", "sessions"]) {
      expect(realpathSync(readlinkSync(join(turnHome, shared)))).toBe(
        realpathSync(join(profile, shared)),
      );
    }
  });

  it.skipIf(process.platform === "win32")(
    "refuses a profile accessible to other users",
    async () => {
      const home = useTestHome();
      const profile = join(home, ".rakazo-kimi-code");
      mkdirSync(profile);
      chmodSync(profile, 0o755);

      await expect(
        kimiCodeAgent.launch({ cwd: home, files: home, instructions: "", toolServer: "", env: {} }),
      ).rejects.toThrow("private directory before using Kimi Code");
    },
  );

  it("names a tool the way Kimi Code reports it", () => {
    expect(kimiToolName("rakazo", "get_weather")).toBe("mcp__rakazo__get_weather");
    expect(kimiToolName("rakazo", "web.search")).toBe("mcp__rakazo__web_search");
    // Past 64 characters Kimi Code shortens the name and adds a hash of the whole of it.
    const long = kimiToolName("rakazo", "a".repeat(80));
    expect(long).toHaveLength(64);
    expect(long).toMatch(/^mcp__rakazo__a+_-?[0-9a-f]{7,8}$/);
    expect(
      kimiCodeAgent.reportedToolName?.({
        sessionUpdate: "tool_call",
        title: "mcp__rakazo__get_weather",
      }),
    ).toBe("mcp__rakazo__get_weather");
    expect(
      kimiCodeAgent.reportedToolName?.({ sessionUpdate: "tool_call_update", title: "done" }),
    ).toBeUndefined();
  });

  it("is a deployment model the operator configures with the CLI's own sign-in", () => {
    const model = resolveDeploymentModel({
      PI_DEFAULT_PROVIDER: KIMI_CODE_CLI_PROVIDER_ID,
      PI_DEFAULT_CREDENTIALS: "host",
      PI_DEFAULT_MODEL: "kimi-code/k3",
    });

    expect(model).toMatchObject({ configured: true, hostCredentials: true, key: undefined });
    expect(hostCredentialSource(KIMI_CODE_CLI_PROVIDER_ID)).toBe("CLI");
  });
});
