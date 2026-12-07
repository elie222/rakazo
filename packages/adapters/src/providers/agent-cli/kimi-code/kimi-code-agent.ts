import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { privateProfile } from "../../../cli-models/cli-process.js";
import type { AcpAgentDescriptor } from "../../../runtime/acp/acp-agent.js";
import { KIMI_CODE_CLI_PROVIDER_ID } from "./provider-id.js";

const PROFILE_DIRECTORY = ".rakazo-kimi-code";

/**
 * The profile settings a turn keeps: which models it can run and how. Everything else, such as
 * hooks, MCP servers, skills and permission rules, stays out of the bot's turn.
 */
const KEPT_SETTINGS = ["default_model", "providers", "models", "thinking"];

/**
 * The agent file that replaces Kimi Code's own main agent for the turn. Its body is the whole
 * system prompt, and its tool list allows only the tool server's tools, which also takes every
 * built-in tool out of the model's list.
 */
export function kimiCodeAgentFile(instructions: string, toolServer: string): string {
  return [
    "---",
    "name: agent",
    "description: Rakazo bot",
    "override: true",
    `tools: ["${kimiToolName(toolServer, "*")}"]`,
    "---",
    instructions,
    "",
  ].join("\n");
}

/**
 * The turn's config: the profile's model settings, plus a rule that lets the tool server's tools
 * run without Kimi Code asking first. Rakazo approves its own tools, and any other request stops
 * the turn.
 */
export async function kimiCodeConfig(profileConfig: string, toolServer: string): Promise<string> {
  // Loaded only when a Kimi Code turn starts.
  const { parse, stringify } = await import("smol-toml");
  const profile = parse(profileConfig);
  const kept = Object.fromEntries(
    KEPT_SETTINGS.flatMap((key) => (key in profile ? [[key, profile[key]]] : [])),
  );
  return stringify({
    ...kept,
    telemetry: false,
    permission: { rules: [{ decision: "allow", pattern: kimiToolName(toolServer, "*") }] },
  });
}

/** Kimi Code's name for an MCP server's tool: sanitized parts, hashed past 64 characters. */
export function kimiToolName(server: string, tool: string): string {
  const part = (text: string) => text.replaceAll(/[^a-zA-Z0-9_*-]/g, "_").replaceAll(/_+/g, "_");
  const full = `mcp__${part(server)}__${part(tool)}`;
  if (full.length <= 64) return full;
  let hash = 0x811c9dc5;
  for (let index = 0; index < full.length; index++) {
    hash ^= full.codePointAt(index)!;
    hash = Math.trunc(Math.imul(hash, 0x01000193));
  }
  // Signed, as Kimi Code prints it, so a negative hash keeps its minus sign.
  const suffix = hash.toString(16).padStart(8, "0");
  return `${full.slice(0, 64 - suffix.length - 1)}_${suffix}`;
}

/**
 * Kimi Code takes its system prompt and tool list only from its home folder, so each turn gets a
 * home of its own: the profile's model settings, a link to the profile's sign-in so refreshed
 * tokens are kept, and the turn's agent file. The operator signs in once, or adds a provider to
 * the profile's config.toml, as the user that runs the Rakazo worker.
 */
export const kimiCodeAgent: AcpAgentDescriptor = {
  id: KIMI_CODE_CLI_PROVIDER_ID,
  label: "Kimi Code",
  command: "kimi",
  acceptsImages: true,
  notInstalled:
    "Kimi Code is not installed on this server. Install it for the user that runs the Rakazo worker.",
  signIn: `Run \`KIMI_CODE_HOME="$HOME/${PROFILE_DIRECTORY}" kimi login\` as the user that runs the Rakazo worker.`,
  async launch({ files, instructions, toolServer, env }) {
    const profile = await privateProfile(PROFILE_DIRECTORY, "Kimi Code");
    const home = join(files, "kimi-home");
    await mkdir(join(home, "agents"), { recursive: true, mode: 0o700 });
    let config = "";
    try {
      config = await readFile(join(profile, "config.toml"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await writeFile(join(home, "config.toml"), await kimiCodeConfig(config, toolServer), {
      mode: 0o600,
    });
    // Sessions live with the profile so a chat's next turn can resume its session.
    for (const shared of ["credentials", "sessions"]) {
      await mkdir(join(profile, shared), { recursive: true, mode: 0o700 });
      // A junction on Windows, which needs no extra privilege; a plain link elsewhere.
      await symlink(join(profile, shared), join(home, shared), "junction");
    }
    await writeFile(join(home, "agents", "agent.md"), kimiCodeAgentFile(instructions, toolServer), {
      mode: 0o600,
    });
    return {
      args: ["acp"],
      env: {
        ...env,
        KIMI_CODE_HOME: home,
        KIMI_CODE_NO_AUTO_UPDATE: "1",
        KIMI_DISABLE_TELEMETRY: "1",
      },
    };
  },
  toolCallName: kimiToolName,
  // Kimi Code names a call only in its first update's title.
  reportedToolName: (update) =>
    typeof update.name === "string"
      ? update.name
      : update.sessionUpdate === "tool_call" && typeof update.title === "string"
        ? update.title
        : undefined,
};
