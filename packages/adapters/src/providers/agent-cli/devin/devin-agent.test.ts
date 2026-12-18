import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { devinAgent } from "./devin-agent.js";

let files: string | undefined;

afterEach(() => {
  if (files) rmSync(files, { recursive: true, force: true });
  files = undefined;
});

describe("devinAgent", () => {
  it("starts with every tool of its own off and its settings sources ignored", async () => {
    files = mkdtempSync(join(tmpdir(), "rakazo-devin-test-"));

    const launch = await devinAgent.launch({
      files,
      instructions: "You are Pip.",
      toolServer: "rakazo",
      env: { PATH: "/usr/bin" },
    });

    const config = JSON.parse(readFileSync(join(files, "config.json"), "utf8"));
    expect(launch.args).toContain(join(files, "config.json"));
    expect(config.disabled_tools).toEqual(
      expect.arrayContaining(["read", "write", "edit", "exec", "fetch", "run_subagent"]),
    );
    expect(config.disabled_tools).not.toContain("mcp_list_tools");
    expect(Object.values(config.read_config_from)).not.toContain(true);
    expect(launch.env.XDG_CONFIG_HOME).toBe(files);
  });

  it("names a tool of the tool server the way Devin reports it", () => {
    expect(devinAgent.toolCallName("rakazo", "get_weather")).toBe("mcp__rakazo__get_weather");
    expect(
      devinAgent.reportedToolName?.({ _meta: { "cognition.ai/toolName": "mcp__rakazo__a" } }),
    ).toBe("mcp__rakazo__a");
  });

  it("does not count Devin listing the tool server's tools as a tool call", () => {
    const listing = {
      _meta: { "cognition.ai/inferenceToolName": "mcp_list_tools" },
      rawInput: { server_name: "rakazo" },
    };

    expect(devinAgent.isToolDiscovery?.(listing, "rakazo")).toBe(true);
    expect(devinAgent.isToolDiscovery?.(listing, "other")).toBe(false);
    expect(devinAgent.reportedToolName?.(listing)).toBeUndefined();
  });
});
