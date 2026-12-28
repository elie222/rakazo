import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hostCredentialSource, resolveDeploymentModel } from "../../../models/deployment-model.js";
import { agentCliModelSeesImages, modelAcceptsImageInput } from "../../../models/model-vision.js";
import { openCodeAgent } from "./opencode-agent.js";
import { OPENCODE_CLI_PROVIDER_ID } from "./provider-id.js";

let files: string | undefined;

afterEach(() => {
  if (files) rmSync(files, { recursive: true, force: true });
  files = undefined;
});

describe("openCodeAgent", () => {
  it("starts OpenCode with only the tool server allowed and Rakazo's instructions as its prompt", async () => {
    files = mkdtempSync(join(tmpdir(), "rakazo-opencode-test-"));

    const launch = await openCodeAgent.launch({
      cwd: files,
      files,
      instructions: "You are Pip.",
      toolServer: "rakazo",
      env: { PATH: "/usr/bin", HOME: "/home/operator" },
    });

    expect(launch.args).toEqual(["acp"]);
    expect(launch.env).toMatchObject({
      // OpenCode's own installer puts it in a folder of its own.
      PATH: ["/usr/bin", join(homedir(), ".opencode", "bin")].join(delimiter),
      HOME: "/home/operator",
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
    });
    // The operator's own config folder (plugins, MCP servers, instructions) is swapped for an
    // empty one; their sign-in lives elsewhere and is untouched.
    expect(readdirSync(launch.env.OPENCODE_CONFIG_DIR!)).toEqual([]);
    expect(readdirSync(launch.env.XDG_CONFIG_HOME!)).toEqual([]);
    const config = JSON.parse(readFileSync(launch.env.OPENCODE_CONFIG!, "utf8"));
    const permission = { "*": "deny", "rakazo_*": "allow" };
    expect(config).toMatchObject({
      permission,
      default_agent: "rakazo",
      agent: { rakazo: { mode: "primary", prompt: "You are Pip.", permission } },
      plugins: ["-opencode.tool.skill"],
    });
  });

  it("reads a tool call's name from the title where older releases put it", () => {
    expect(
      openCodeAgent.reportedToolName?.({ sessionUpdate: "tool_call", title: "rakazo_get_weather" }),
    ).toBe("rakazo_get_weather");
    expect(
      openCodeAgent.reportedToolName?.({ sessionUpdate: "tool_call_update", title: "Paris" }),
    ).toBeUndefined();
  });

  it("recognizes older releases' answer for a session they no longer have", () => {
    expect(
      openCodeAgent.isMissingSession?.({
        code: -32603,
        message: "Internal error: OpenCode service failure",
        data: { service: "session" },
      }),
    ).toBe(true);
    expect(
      openCodeAgent.isMissingSession?.({ code: -32603, message: "Internal error", data: {} }),
    ).toBe(false);
  });

  it("lets its bots see images when the model it runs takes them", () => {
    // A model the catalog knows decides; one it does not is taken at the CLI's word.
    expect(
      modelAcceptsImageInput(OPENCODE_CLI_PROVIDER_ID, "openrouter/anthropic/claude-haiku-4.5"),
    ).toBe(true);
    expect(modelAcceptsImageInput(OPENCODE_CLI_PROVIDER_ID, "opencode/big-pickle")).toBe(false);
    expect(modelAcceptsImageInput(OPENCODE_CLI_PROVIDER_ID, "local/some-model")).toBe(true);
    // The runtime asks the same of the model itself, whatever computer-use model a run also has.
    expect(agentCliModelSeesImages(openCodeAgent, "opencode/big-pickle")).toBe(false);
  });

  it("is a deployment model the operator configures with the CLI's own sign-in", () => {
    const model = resolveDeploymentModel({
      PI_DEFAULT_PROVIDER: OPENCODE_CLI_PROVIDER_ID,
      PI_DEFAULT_CREDENTIALS: "host",
      PI_DEFAULT_MODEL: "opencode/big-pickle",
    });

    expect(model).toMatchObject({ configured: true, hostCredentials: true, key: undefined });
    expect(hostCredentialSource(OPENCODE_CLI_PROVIDER_ID)).toBe("CLI");
  });
});
