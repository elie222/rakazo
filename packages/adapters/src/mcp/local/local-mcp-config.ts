import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@rakazo/core";
import { LOCAL_MCP_MAX_SERVERS, LocalMcpError } from "./local-mcp-protocol.js";

const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_ARGS = 100;
const MAX_ENV = 100;
/** The native prompt shows the whole launch, so one too long to read there is refused. */
const MAX_REVIEW_CHARS = 2_000;
const CONFIG_NAMES = [".mcp.json", "mcp.json"];
/** These load code into the process, which the reviewed command would not show. */
const CODE_LOADING_ENV = /^(?:DYLD_|LD_|NODE_OPTIONS$|ELECTRON_RUN_AS_NODE$)/i;

const CREDENTIAL_NAME = /key|token|secret|passw|credential|auth/i;
const URL_WITH_PASSWORD = /:\/\/[^/\s]*:[^/\s]*@/;

/**
 * Hidden in the prompt and removed from what the server sends back. Any other variable is an
 * ordinary setting: it is shown, since some make the program load other code, and left in answers.
 */
export const isCredentialVariable = (name: string, value: string) =>
  CREDENTIAL_NAME.test(name) || URL_WITH_PASSWORD.test(value);

/** One launch exactly as it runs. `env` values never leave the computer. */
export interface LocalMcpLaunch {
  command: string;
  /** What `command` resolves to, so a swapped link counts as a change. */
  target: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface LocalMcpHostSystem {
  platform: NodeJS.Platform;
  home: string;
  /** Absolute folders searched for a bare command, and the server's own PATH. */
  searchPath: string[];
}

export function localMcpSearchPath(inherited: string, home: string, platform: string) {
  const paths = platform === "win32" ? path.win32 : path.posix;
  // An app opened from the desktop gets a short PATH without the usual install folders.
  const usual =
    platform === "win32"
      ? []
      : ["/opt/homebrew/bin", "/usr/local/bin", paths.join(home, ".local", "bin")];
  const given = inherited.split(paths.delimiter);
  return [...new Set([...given, ...usual])].filter((dir) => paths.isAbsolute(dir));
}

/** The configs in a folder the person chose: its own, or one folder of settings below it. */
export async function findLocalMcpConfigs(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true });
  const hidden = entries.filter((entry) => entry.isDirectory() && entry.name.startsWith("."));
  const candidates = [
    ...CONFIG_NAMES.map((name) => path.join(folder, name)),
    ...hidden.map((entry) => path.join(folder, entry.name, "mcp.json")),
  ];
  const found = await Promise.all(
    candidates.map((file) =>
      stat(file).then(
        (info) => info.isFile(),
        () => false,
      ),
    ),
  );
  return candidates.filter((_, index) => found[index]).slice(0, LOCAL_MCP_MAX_SERVERS);
}

/** The stdio servers a config names, unread beyond their names. Nothing here starts one. */
export async function readLocalMcpConfig(file: string): Promise<Map<string, unknown>> {
  const config: unknown = await readConfigJson(file);
  const servers = isRecord(config) ? (config.mcpServers ?? config.servers) : undefined;
  if (!isRecord(servers)) return new Map();
  return new Map(
    Object.entries(servers)
      .filter(([, entry]) => isRecord(entry) && !entry.url && entry.disabled !== true)
      .slice(0, LOCAL_MCP_MAX_SERVERS),
  );
}

async function readConfigJson(file: string): Promise<unknown> {
  // Opening a pipe would otherwise wait for a writer that never comes.
  const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_CONFIG_BYTES)
      throw new LocalMcpError("The config is not a readable file.");
    const buffer = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let size = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
      if (size > MAX_CONFIG_BYTES) throw new LocalMcpError("The config is not a readable file.");
    }
    return JSON.parse(buffer.toString("utf8", 0, size));
  } catch (error) {
    if (error instanceof SyntaxError) throw new LocalMcpError("The config is not valid JSON.");
    throw error;
  } finally {
    await handle.close();
  }
}

/** A name safe to show in a native prompt and to send as the tool source's label. */
export function localMcpServerName(name: string): string {
  return (
    name
      .replace(/[\p{C}\p{Z}]+/gu, " ")
      .trim()
      .slice(0, 100) || "MCP server"
  );
}

export async function resolveLocalMcpLaunch(
  configPath: string,
  entry: unknown,
  system: LocalMcpHostSystem,
): Promise<LocalMcpLaunch> {
  if (!isRecord(entry) || typeof entry.command !== "string" || !entry.command.trim())
    throw new LocalMcpError("It has no command to run.");
  if (entry.type !== undefined && entry.type !== "stdio")
    throw new LocalMcpError("It is not a local (stdio) server.");
  const args = entry.args ?? [];
  const env = entry.env ?? {};
  if (!isStringArray(args) || args.length > MAX_ARGS)
    throw new LocalMcpError("Its arguments are not a list of text.");
  if (!isStringRecord(env) || Object.keys(env).length > MAX_ENV)
    throw new LocalMcpError("Its environment is not a list of text values.");
  if (entry.cwd !== undefined && typeof entry.cwd !== "string")
    throw new LocalMcpError("Its working folder is not text.");
  const texts = [entry.command, ...args, entry.cwd ?? "", ...Object.values(env)];
  if (texts.some((text) => text.includes("\0")))
    throw new LocalMcpError("Its launch contains characters that cannot be reviewed.");
  // Expanding these would pass on shell variables the person never reviewed.
  if (texts.some((text) => text.includes("${")))
    throw new LocalMcpError("It uses shell variables. Write the values in the config instead.");
  for (const name of Object.keys(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
      throw new LocalMcpError("It sets an environment variable with an invalid name.");
    if (CODE_LOADING_ENV.test(name))
      throw new LocalMcpError("It sets an environment variable that loads other code.");
  }
  const cwd = path.resolve(configFolder(configPath), entry.cwd ?? "");
  const command = await resolveCommand(entry.command.trim(), cwd, system);
  const launch = { command, target: await realpath(command), args, cwd, env };
  if (launchReviewLines(launch).join("\n").length > MAX_REVIEW_CHARS)
    throw new LocalMcpError("Its command is too long to review.");
  return launch;
}

/** A settings folder such as `project/.tool/mcp.json` belongs to the project around it. */
function configFolder(configPath: string): string {
  const folder = path.dirname(configPath);
  return path.basename(folder).startsWith(".") ? path.dirname(folder) : folder;
}

async function resolveCommand(command: string, cwd: string, system: LocalMcpHostSystem) {
  const located = /[\\/]/.test(command);
  const bases = located
    ? [path.resolve(cwd, command)]
    : system.searchPath.map((dir) => path.join(dir, command));
  for (const base of bases) {
    // A .cmd or .bat file only runs through a shell, which could reinterpret its arguments.
    const file = system.platform === "win32" && !/\.exe$/i.test(base) ? `${base}.exe` : base;
    const runnable = await stat(file).then(
      (info) => info.isFile(),
      () => false,
    );
    if (!runnable) continue;
    try {
      await access(file, constants.X_OK);
      return file;
    } catch {
      // Not executable by this account: keep looking, as a shell would.
    }
  }
  throw new LocalMcpError(
    located
      ? "Its command was not found on this computer."
      : "Its command was not found on this computer. Use the full path in the config.",
  );
}

/** Any change to what would run gives another digest. The salt keeps short secrets unguessable. */
export function localMcpLaunchDigest(launch: LocalMcpLaunch, salt: string): string {
  const env = Object.entries(launch.env).sort(([a], [b]) => (a < b ? -1 : 1));
  return createHash("sha256")
    .update(JSON.stringify([salt, launch.command, launch.target, launch.args, launch.cwd, env]))
    .digest("hex");
}

/** Text in quotes with every invisible or direction-changing character written out. */
export function visibleLaunchText(text: string): string {
  return JSON.stringify(text).replace(
    /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/gu,
    (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`,
  );
}

/** The launch as the native prompt shows it, one argument a line. */
export function launchReviewLines(launch: LocalMcpLaunch): string[] {
  return [
    visibleLaunchText(launch.command),
    ...(launch.target === launch.command ? [] : [`→ ${visibleLaunchText(launch.target)}`]),
    ...launch.args.map((arg) => `  ${visibleLaunchText(arg)}`),
    `cwd ${visibleLaunchText(launch.cwd)}`,
    ...Object.entries(launch.env).map(([name, value]) =>
      isCredentialVariable(name, value)
        ? `env ${name}=••••`
        : `env ${name}=${visibleLaunchText(value)}`,
    ),
  ];
}

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");
const isStringRecord = (value: unknown): value is Record<string, string> =>
  isRecord(value) && Object.values(value).every((item) => typeof item === "string");
