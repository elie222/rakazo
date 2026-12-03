import { lstat, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isPrivateDirectory } from "../../../cli-models/cli-process.js";
import type { AcpAgentDescriptor } from "../../../runtime/acp/acp-agent.js";
import { ANTIGRAVITY_CLI_PROVIDER_ID } from "./provider-id.js";

const PROFILE_DIRECTORY = ".rakazo-antigravity";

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
  signIn: `Run \`agy acp --gemini-dir "$HOME/${PROFILE_DIRECTORY}" --login\` as the user that runs the Rakazo worker.`,
  async launch({ env }) {
    const profile = join(homedir(), PROFILE_DIRECTORY);
    try {
      await mkdir(profile, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (!isPrivateDirectory(await lstat(profile))) {
      throw new Error(
        `Make ${PROFILE_DIRECTORY} in the Rakazo worker's home a private directory before using Antigravity.`,
      );
    }
    // The CLI advertises HTTP MCP support only with a process per session.
    return { args: ["acp", "--gemini-dir", profile, "--process-per-session"], env };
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
  reportedToolName: (update) =>
    typeof update.name === "string"
      ? update.name
      : update.sessionUpdate === "tool_call" && typeof update.title === "string"
        ? update.title
        : undefined,
};
