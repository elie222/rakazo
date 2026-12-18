import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { AcpAgentDescriptor } from "../../../runtime/acp/acp-agent.js";

export const devinAgent: AcpAgentDescriptor = {
  id: "devin-cli",
  label: "Devin CLI",
  command: "devin",
  acceptsImages: true,
  notInstalled: "Install Devin CLI in ~/.local/bin or on PATH.",
  signIn: "Run devin auth login in Terminal.",
  async launch({ files, env }) {
    // The CLI's search path, not a Rakazo setting; the key may be `Path` on Windows.
    const pathKey =
      process.platform === "win32" && !("PATH" in env) && "Path" in env ? "Path" : "PATH";
    const config = join(files, "config.json");
    const blocked = [
      "read",
      "write",
      "edit",
      "grep",
      "glob",
      "exec",
      "fetch",
      "web_search",
      "run_subagent",
      "read_subagent",
      "scripted_tools",
    ];
    await writeFile(
      config,
      JSON.stringify({
        version: 1,
        permission_mode: "normal",
        subagents_enabled: false,
        auto_update: false,
        disabled_tools: blocked,
        permissions: {
          deny: ["Read(**)", "Write(**)", "Edit(**)", "Exec(*)", "Grep(*)", "Glob(*)", "Fetch(*)"],
        },
        read_config_from: Object.fromEntries(
          [
            "agents_standard",
            "cursor",
            "windsurf",
            "claude",
            "copilot",
            "codex",
            "kiro",
            "opencode",
            "zed",
            "cloud",
          ].map((k) => [k, false]),
        ),
      }),
      { mode: 0o600 },
    );
    return {
      args: [
        "--config",
        config,
        "--permission-mode",
        "normal",
        "acp",
        "--process-model",
        "in-process",
      ],
      env: {
        ...env,
        XDG_CONFIG_HOME: files,
        [pathKey]: [join(homedir(), ".local", "bin"), env[pathKey]].filter(Boolean).join(delimiter),
      },
    };
  },
  toolCallName: (server, tool) => `mcp__${server}__${tool}`,
  promptPrefix: (instructions) =>
    instructions +
    "\nUse only the rakazo MCP tools. Never use built-in tools or external integrations.\n",
  isToolDiscovery(update, server) {
    const meta = update._meta as Record<string, unknown> | undefined;
    const input = update.rawInput as Record<string, unknown> | undefined;
    return (
      meta?.["cognition.ai/inferenceToolName"] === "mcp_list_tools" && input?.server_name === server
    );
  },
  reportedToolName(update) {
    const meta = update._meta as Record<string, unknown> | undefined;
    const name =
      meta?.["cognition.ai/toolName"] ?? meta?.["cognition.ai/inferenceToolName"] ?? update.name;
    return typeof name === "string" && name !== "mcp_list_tools" ? name : undefined;
  },
};
