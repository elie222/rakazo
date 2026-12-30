import type { PluginPreview } from "@rakazo/contracts";
import { isAbortError, isTimeoutError } from "@rakazo/core";
import type { ParsedPlugin } from "./plugin-connectors.js";

/** Public preview deliberately excludes skill bodies and all header values. */
export function pluginPreviewDto(plugin: ParsedPlugin): PluginPreview {
  return {
    // Released clients read saved previews with only the original three formats.
    format:
      plugin.format === "cursor" || plugin.format === "grok" ? plugin.format : "agent-plugins",
    name: plugin.name,
    version: plugin.version,
    description: plugin.description,
    author: plugin.author,
    homepage: plugin.homepage,
    repository: plugin.repository,
    license: plugin.license,
    keywords: plugin.keywords,
    resolvedSha: plugin.resolvedSha,
    digest: plugin.digest,
    skipped: plugin.skipped,
    builtinNames: plugin.builtinNames,
    skills: plugin.skills.map(({ name, description, files }) => ({
      name,
      description,
      ...(files ? { files: Object.keys(files).sort() } : {}),
    })),
    mcpServers: plugin.mcpServers.map(({ name, transport, endpoint, headers }) => ({
      name,
      transport,
      endpoint,
      staticHeaderKeys: Object.keys(headers),
    })),
  };
}

/** Timeouts, aborts, rate limits and server errors say nothing about the plugin itself. */
export function isTransientFetchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (isAbortError(error) || isTimeoutError(error)) return true;
  return /HTTP (403|408|429|5\d\d)|fetch failed|timed? ?out|aborted|ECONN|ENOTFOUND|EAI_AGAIN/i.test(
    error.message,
  );
}

/**
 * Whether a failed plugin load is a fault in our own code. Loading parses the address, fetches
 * it and parses what came back, and reads no store, so any other failure is about the source.
 * The fetch client reports a network failure as a TypeError too, with the cause attached.
 */
export function isPluginLoadFault(error: unknown): boolean {
  if (error instanceof TypeError) return error.cause === undefined;
  return error instanceof ReferenceError || error instanceof RangeError;
}
