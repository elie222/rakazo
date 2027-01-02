import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { privateProfile } from "../../../cli-models/cli-process.js";
import { ownerCliEnvironment } from "../../../cli-models/owner-cli-profile.js";
import type { AcpAgentDescriptor } from "../../../runtime/acp/acp-agent.js";
import { fileToolInstructions } from "./antigravity.prompt.js";
import { withCliPath } from "./cli-environment.js";
import { signInOwner } from "./owner-sign-in.js";
import { ANTIGRAVITY_CLI_PROVIDER_ID } from "./provider-id.js";

const PROFILE_DIRECTORY = ".rakazo-antigravity";

export const ANTIGRAVITY_SIGN_IN_COMMAND = `agy acp --gemini-dir "$HOME/${PROFILE_DIRECTORY}" --login`;

/**
 * The operator signs in through `agy acp --login` using the same profile as the bots. Every
 * session turns off the CLI's built-in tools, loads Rakazo's tool server up front so its calls
 * carry the server's name, and appends Rakazo's instructions to the CLI's system prompt.
 */
export const antigravityAgent: AcpAgentDescriptor = {
  id: ANTIGRAVITY_CLI_PROVIDER_ID,
  label: "Antigravity",
  command: "agy",
  acceptsImages: true,
  notInstalled:
    "The Antigravity CLI is not installed on this server. Install it for the user that runs the Rakazo worker.",
  signIn: `Run \`${ANTIGRAVITY_SIGN_IN_COMMAND}\` as the user that runs the Rakazo worker.`,
  signInOwner,
  forOwnerHome(home) {
    return {
      ...antigravityAgent,
      signIn: "Connect your account in model settings.",
      async launch({ cwd, env }) {
        return {
          args: await launchArgs(cwd, join(home, ".gemini")),
          env: ownerCliEnvironment(home, withCliPath(env)),
        };
      },
    };
  },
  async launch({ cwd, env }) {
    const profile = await privateProfile(PROFILE_DIRECTORY, "Antigravity");
    return {
      args: await launchArgs(cwd, profile),
      env: withCliPath(env),
    };
  },
  sessionMeta: ({ instructions, toolServer, toolNames }) => ({
    antigravity: {
      enabledTools: [],
      eagerMcpServers: toolServer ? [toolServer] : [],
      systemPrompt: { append: instructions + fileToolInstructions(toolServer, toolNames) },
    },
  }),
  toolCallName: (toolServer, tool) => `${toolServer}_${tool}`,
  // The CLI names a call in its first update's title, prefixed with its MCP server's name.
  // Newer versions also put "mcp_" before a client's server name and older ones do not; the
  // CLI updates itself, so accept both.
  reportedToolName: (update) => {
    const name =
      typeof update.name === "string"
        ? update.name
        : update.sessionUpdate === "tool_call" && typeof update.title === "string"
          ? update.title
          : undefined;
    return name?.replace(/^mcp_/, "");
  },
  // Antigravity CLI 1.6.4 still exposes its built-in `manage_task` tool despite `enabledTools: []`
  // and `tools: []`. Cancel/ignore it instead of aborting the entire turn.
  deniedOwnTools: new Set(["manage_task"]),
};

async function launchArgs(cwd: string, profile: string) {
  // Antigravity 1.6.1 still runs native tools with enabledTools: [] alone.
  // Publish the workspace agent atomically because parallel turns share this directory.
  const agents = join(cwd, ".agents", "agents");
  await mkdir(agents, { recursive: true, mode: 0o700 });
  const temporary = join(agents, randomUUID());
  await writeFile(temporary, "---\nname: rakazo\ndescription: Rakazo\ntools: []\n---\n", {
    mode: 0o600,
  });
  await rename(temporary, join(agents, "rakazo.md"));
  // The CLI advertises HTTP MCP support only with a process per session.
  return ["acp", "--gemini-dir", profile, "--process-per-session", "--agent", "rakazo"];
}
