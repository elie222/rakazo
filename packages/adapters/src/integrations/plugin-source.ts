import { isTimeoutError } from "@rakazo/core";
import type { PluginSourceRef } from "./plugin-connectors.js";

export type PluginTreeEntry = {
  path: string;
  type: string;
  mode: string;
  size?: number;
  sha?: string;
};

function hasControlCharacters(value: string): boolean {
  return [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
}

export function safePath(path: string): string {
  if (
    !path ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path.includes("%") ||
    /[#?]/.test(path) ||
    path.split("/").some((p) => !p || p === "." || p === "..") ||
    hasControlCharacters(path)
  ) {
    throw new Error("Plugin paths must stay inside the plugin directory");
  }
  return path;
}

/** URL syntax: https://host/owner/repo[.git][@ref][#subdir].
 * GitHub's /tree/ref/subdir form is accepted for single-segment refs. */
export function parsePluginSource(source: string): PluginSourceRef {
  const input = source.trim();
  if (!input || input.length > 2048) throw new Error("Plugin source must be an HTTPS git URL");
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error("Plugin source must be an HTTPS git URL");
  }
  if (url.protocol !== "https:") throw new Error("Plugin source must use HTTPS");
  if (url.username || url.password) throw new Error("Plugin source must not contain credentials");
  if (url.search || url.port)
    throw new Error("Plugin source must not contain a query or custom port");
  const subdirFromHash = url.hash.slice(1);
  url.hash = "";
  let path = url.pathname.replace(/\/$/, "");
  let ref: string | undefined;
  const at = path.indexOf("@");
  if (at >= 0) {
    ref = path.slice(at + 1);
    path = path.slice(0, at);
  }
  let subdir = subdirFromHash || undefined;
  const tree = /^\/([^/]+)\/([^/]+)\/tree\/([^/]+)(?:\/(.+))?$/.exec(path);
  if (url.hostname === "github.com" && tree) {
    path = `/${tree[1]}/${tree[2]}`;
    ref ??= tree[3];
    subdir ??= tree[4];
  }
  path = path.replace(/\.git$/, "");
  if (
    !/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(path) ||
    path.split("/").some((p) => p === "." || p === "..")
  ) {
    throw new Error("Plugin source must identify an owner and repository");
  }
  if (
    ref !== undefined &&
    (!ref ||
      ref.length > 200 ||
      ref.includes("..") ||
      /[%#?\\\s]/.test(ref) ||
      hasControlCharacters(ref))
  ) {
    throw new Error("Plugin ref is invalid");
  }
  if (subdir) safePath(subdir);
  url.pathname = url.hostname === "github.com" ? path.toLowerCase() : path;
  return { gitUrl: url.toString().replace(/\/$/, ""), ref, subdir };
}

const PLUGIN_SOURCE_ERROR_MESSAGES: Record<string, string> = {
  "Plugin source must be an HTTPS git URL":
    "Enter a public GitHub URL, like https://github.com/owner/repo.",
  "Plugin source must use HTTPS": "Enter a public GitHub URL starting with https://.",
  "Plugin source must not contain credentials":
    "Remove any username or password from the GitHub URL.",
  "Plugin source must not contain a query or custom port":
    "Remove query parameters or port numbers from the GitHub URL.",
  "Plugin source must identify an owner and repository":
    "Enter a GitHub repository URL with an owner and repo name (https://github.com/owner/repo).",
  "Plugin ref is invalid": "The branch, tag, or commit in that URL is not valid.",
  "Plugin paths must stay inside the plugin directory":
    "The subfolder path in that URL is not valid.",
  "Only public github.com plugin sources are supported right now":
    "Only public github.com repositories are supported.",
  "Plugin directory has too many files":
    "This repository has too many files. Link directly to a plugin or skill subfolder (e.g. /tree/main/my-plugin).",
  "Plugin repository tree is incomplete":
    "This repository is too large to read from GitHub. Host the plugin in a smaller repository.",
  "Skill catalog has too many skills":
    "This repository has too many skills. Link directly to a smaller subfolder.",
  "Plugin file is too large":
    "This plugin exceeds the size limit. Link to a smaller plugin or skill subfolder.",
  "Plugin content is too large":
    "This plugin exceeds the size limit. Link to a smaller plugin or skill subfolder.",
  "Response is too large":
    "This repository is too large to read from GitHub. Host the plugin in a smaller repository.",
  "No plugin manifest or Agent Skills files found":
    "No plugin.json or SKILL.md found in this repository. Point to a folder that contains one.",
  "No plugin manifest found":
    "No plugin.json or SKILL.md found in this repository. Point to a folder that contains one.",
  "Unsupported plugin manifest":
    "Unsupported plugin manifest. Expected plugin.json (Agent Plugins, Claude, Cursor, Codex, or Grok) or SKILL.md files.",
  "Unsupported Agent Plugins schema": "Unsupported plugin.json schema version.",
  "Plugin manifest must be an object": "The plugin.json manifest must be a JSON object.",
  "Plugin manifest has invalid metadata or name":
    "The plugin.json manifest has an invalid name or metadata.",
  "Could not infer a name for this skill bundle":
    "Could not determine a name for this skill bundle.",
  "Plugin commit SHA did not match the requested pin":
    "The commit SHA in that URL did not match the repository.",
};

/**
 * Turns a known plugin validation or GitHub fetch failure into a clear user-facing message,
 * falling back to `fallback` for unexpected or low-level network errors so internal details
 * are never leaked.
 */
export function pluginSourceErrorMessage(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  if (isTimeoutError(error)) return "Timed out while reading from GitHub. Try again.";
  if (error instanceof SyntaxError) return "A JSON file in this plugin is not valid JSON.";
  const mapped = PLUGIN_SOURCE_ERROR_MESSAGES[error.message];
  if (mapped) return mapped;
  if (/^Plugin subdirectory ".+" not found$/.test(error.message)) {
    return "The requested subfolder was not found in this repository.";
  }
  if (/HTTP 404\b/.test(error.message)) {
    return "Repository or branch not found. Make sure it is a public GitHub repository.";
  }
  if (/HTTP (403|429)\b/.test(error.message)) {
    return "GitHub rate-limited this request. Try again in a few minutes.";
  }
  return fallback;
}
