import { lstat, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { privateProfile } from "../../../cli-models/cli-process.js";
import type { AcpAgentDescriptor } from "../../../runtime/acp/acp-agent.js";
import { MISTRAL_VIBE_CLI_PROVIDER_ID } from "./provider-id.js";

const PROFILE_DIRECTORY = ".rakazo-mistral-vibe";

export const MISTRAL_VIBE_SIGN_IN_COMMAND = `VIBE_HOME="$HOME/${PROFILE_DIRECTORY}" vibe-acp --setup`;

/**
 * The profile settings a turn keeps: which models and providers it can run. Everything else, such
 * as MCP servers, connectors, hooks, skills, plugins and tool overrides, stays out of the turn.
 */
const KEPT_SETTINGS = [
  "active_model",
  "providers",
  "models",
  "allowed_models",
  "vision_model",
  "utility_models",
  "auto_compact_threshold",
  "enable_model_catalog",
  "enable_builtin_models",
] as const;

/**
 * Auth and catalog cache files stored directly in `VIBE_HOME`. Copied into each turn's private
 * home with mode `0600` so the CLI can authenticate without sharing writable config or leaking
 * non-model settings.
 */
const SHARED_PROFILE_FILES = [
  ".env",
  "auth_mechanism.json",
  "oidc_tokens.json",
  "oidc_tokens.sealed.json",
  "whoami_cache.json",
  "api_key_scope_cache.json",
  "model_catalog_cache.json",
] as const;

/**
 * The turn's config: the profile's model settings, Rakazo's system prompt, and a tool filter that
 * allows only the tool server's tools (or disables all tools when a turn carries none).
 */
async function mistralVibeConfig(profileConfig: string, toolServer: string): Promise<string> {
  // Loaded only when a Mistral Vibe turn starts.
  const { parse, stringify } = await import("smol-toml");
  const profile = parse(profileConfig);
  const kept = Object.fromEntries(
    KEPT_SETTINGS.flatMap((key) => (key in profile ? [[key, profile[key]]] : [])),
  );
  return stringify({
    ...kept,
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
    ...(toolServer
      ? { enabled_tools: [`${toolServer}_*`], disabled_tools: [] }
      : { enabled_tools: [], disabled_tools: ["*"] }),
  });
}

async function copyProfileFileIfPresent(profile: string, home: string, filename: string) {
  const source = join(profile, filename);
  try {
    const stats = await lstat(source);
    if (!stats.isFile()) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  await writeFile(join(home, filename), await readFile(source), { mode: 0o600 });
}

/**
 * Mistral Vibe reads its config, prompts and auth from `VIBE_HOME`, so each turn gets a home of
 * its own: the profile's model settings, the turn's system prompt, a link to the profile's session
 * logs so a chat's next turn can resume, and an empty `AGENTS_HOME` so global skills stay out. The
 * operator signs in once with `vibe-acp --setup` as the user that runs the Rakazo worker.
 */
export const mistralVibeAgent: AcpAgentDescriptor = {
  id: MISTRAL_VIBE_CLI_PROVIDER_ID,
  label: "Mistral Vibe",
  command: "vibe-acp",
  acceptsImages: true,
  notInstalled:
    "Mistral Vibe is not installed on this server. Install it for the user that runs the Rakazo worker.",
  signIn: `Run \`${MISTRAL_VIBE_SIGN_IN_COMMAND}\` as the user that runs the Rakazo worker.`,
  async launch({ files, instructions, toolServer, env }) {
    const profile = await privateProfile(PROFILE_DIRECTORY, "Mistral Vibe");
    const home = join(files, "vibe-home");
    const agentsHome = join(files, "agents-home");
    await mkdir(join(home, "prompts"), { recursive: true, mode: 0o700 });
    await mkdir(agentsHome, { mode: 0o700 });

    let config = "";
    try {
      config = await readFile(join(profile, "config.toml"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await writeFile(join(home, "config.toml"), await mistralVibeConfig(config, toolServer), {
      mode: 0o600,
    });
    await writeFile(join(home, "prompts", "rakazo.md"), instructions ? `${instructions}\n` : "", {
      mode: 0o600,
    });

    // Session logs live with the profile so a chat's next turn can resume its session.
    await mkdir(join(profile, "logs"), { recursive: true, mode: 0o700 });
    await symlink(join(profile, "logs"), join(home, "logs"), "junction");

    for (const filename of SHARED_PROFILE_FILES) {
      await copyProfileFileIfPresent(profile, home, filename);
    }

    return {
      args: [],
      env: {
        ...env,
        VIBE_HOME: home,
        AGENTS_HOME: agentsHome,
      },
    };
  },
  toolCallName: (toolServer, tool) => `${toolServer}_${tool}`,
  // Mistral Vibe carries the canonical tool name in `_meta.tool_name` on tool updates and
  // permission requests, and falls back to `title` on `tool_call` when `_meta` is absent.
  reportedToolName: (update) => {
    if (typeof update.name === "string") return update.name;
    const meta = update._meta;
    if (
      typeof meta === "object" &&
      meta !== null &&
      typeof (meta as Record<string, unknown>).tool_name === "string"
    ) {
      return (meta as Record<string, unknown>).tool_name as string;
    }
    return update.sessionUpdate === "tool_call" && typeof update.title === "string"
      ? update.title
      : undefined;
  },
};
