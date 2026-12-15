import { Buffer } from "node:buffer";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ComputerFile } from "@rakazo/adapter-kit";
import { FILE_ARGUMENTS, offersFileArguments } from "./mcp-connector.tool-definition.js";

/** Below this an encoded file is too short to redact from a result without mangling it. */
const MIN_REDACTED_LENGTH = 16;

/**
 * Replaces each attached file's path with the file's base64 for the server. The model, the
 * approval card and the stored call only ever hold the path; `secrets` lets the caller keep the
 * base64 out of what comes back.
 */
export async function resolveFileArguments(
  args: Record<string, unknown>,
  read: ((path: string) => Promise<ComputerFile>) | undefined,
  schema: () => Promise<Tool["inputSchema"] | undefined>,
): Promise<{ args: Record<string, unknown>; secrets: string[] } | { error: string }> {
  const { [FILE_ARGUMENTS]: files, ...rest } = args;
  if (files === undefined) return { args, secrets: [] };
  let declared: Tool["inputSchema"] | undefined;
  try {
    declared = await schema();
  } catch {
    return { error: "could not check the tool for file arguments" };
  }
  // A tool that was not offered the argument owns it, so it goes to the server as given.
  if (!declared || !offersFileArguments(declared)) return { args, secrets: [] };
  const properties = declared.properties as Record<string, { type?: unknown }>;
  const entries =
    files && typeof files === "object" && !Array.isArray(files) ? Object.entries(files) : [];
  if (entries.length === 0 || entries.some(([, path]) => typeof path !== "string" || !path)) {
    return { error: `${FILE_ARGUMENTS} must map argument names to file paths` };
  }
  const resolved = { ...rest };
  const secrets: string[] = [];
  for (const [name, path] of entries as [string, string][]) {
    if (properties[name]?.type !== "string") {
      return { error: `${name} is not a string argument of this tool` };
    }
    if (Object.hasOwn(rest, name)) {
      return { error: `${name} is set as a value and as a file; use one` };
    }
    if (!read) return { error: "no computer is configured for this bot" };
    try {
      const encoded = Buffer.from((await read(path)).content).toString("base64");
      resolved[name] = encoded;
      if (encoded.length >= MIN_REDACTED_LENGTH) secrets.push(encoded);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "could not be read";
      return { error: `Could not attach ${path} as ${name}: ${reason}` };
    }
  }
  return { args: resolved, secrets };
}
