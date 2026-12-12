import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { privateProfile } from "../../../cli-models/cli-process.js";
import { ownerCliEnvironment } from "../../../cli-models/owner-cli-profile.js";
import type { AcpAgentDescriptor } from "../../../runtime/acp/acp-agent.js";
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
      async launch({ env }) {
        return {
          args: ["acp", "--gemini-dir", join(home, ".gemini"), "--process-per-session"],
          env: ownerCliEnvironment(home, env),
        };
      },
    };
  },
  async launch({ env }) {
    const profile = await privateProfile(PROFILE_DIRECTORY, "Antigravity");
    const cliBinDir = join(homedir(), ".antigravity", "antigravity", "bin");
    const pathKey =
      process.platform === "win32" && !("PATH" in env) && "Path" in env ? "Path" : "PATH";
    const currentPath = env[pathKey] ?? "";
    const parts = currentPath.split(delimiter).filter(Boolean);
    const nextEnv = parts.includes(cliBinDir)
      ? env
      : { ...env, [pathKey]: [...parts, cliBinDir].join(delimiter) };
    // The CLI advertises HTTP MCP support only with a process per session.
    return { args: ["acp", "--gemini-dir", profile, "--process-per-session"], env: nextEnv };
  },
  sessionMeta: ({ instructions, toolServer }) => ({
    antigravity: {
      enabledTools: [],
      eagerMcpServers: toolServer ? [toolServer] : [],
      systemPrompt: { append: instructions },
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
};
