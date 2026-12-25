import { Buffer } from "node:buffer";
import type { ComputerFile } from "@rakazo/adapter-kit";
import { COMPUTER_FILE_MAX_BYTES } from "@rakazo/adapter-kit";
import { FILE_ARGUMENTS } from "./mcp-connector.tool-definition.js";

/** Below this an encoded file is too short to redact from a result without mangling it. */
const MIN_REDACTED_LENGTH = 16;

/** A file argument the call cannot send; the server is not called. */
export class McpFileArgumentError extends Error {}

/**
 * Replaces the path in each string argument the call names with that file's base64 for the
 * server. The model, the approval card and the stored call only ever hold the path; `secrets` lets
 * the caller keep the base64 out of what comes back. `attachable` names the arguments the tool was
 * offered.
 */
export async function resolveFileArguments(
  args: Record<string, unknown>,
  attachable: readonly string[] | undefined,
  read: ((path: string) => Promise<ComputerFile>) | undefined,
): Promise<{ args: Record<string, unknown>; secrets: string[] }> {
  const { [FILE_ARGUMENTS]: files, ...rest } = args;
  // A tool that was not offered the argument owns it, so it goes to the server as given.
  if (!attachable || files === undefined) return { args, secrets: [] };
  if (!Array.isArray(files)) {
    throw new McpFileArgumentError(`${FILE_ARGUMENTS} must list the arguments that hold a path`);
  }
  if (files.length === 0) return { args: rest, secrets: [] };
  const names = [...new Set(files)];
  for (const name of names) {
    if (typeof name !== "string" || !attachable.includes(name)) {
      throw new McpFileArgumentError(`${String(name)} is not a string argument of this tool`);
    }
    if (typeof rest[name] !== "string" || !rest[name]) {
      throw new McpFileArgumentError(`${name} must be set to the path of a file`);
    }
  }
  if (!read) throw new McpFileArgumentError("no computer is configured for this bot");
  const resolved = { ...rest };
  const secrets: string[] = [];
  let total = 0;
  for (const name of names as string[]) {
    const path = rest[name] as string;
    let content: Uint8Array;
    try {
      content = (await read(path)).content;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "could not be read";
      throw new McpFileArgumentError(`Could not attach ${path} as ${name}: ${reason}`);
    }
    total += content.byteLength;
    if (total > COMPUTER_FILE_MAX_BYTES) {
      throw new McpFileArgumentError(
        `The attached files exceed ${COMPUTER_FILE_MAX_BYTES} bytes together`,
      );
    }
    const encoded = Buffer.from(content).toString("base64");
    resolved[name] = encoded;
    if (encoded.length >= MIN_REDACTED_LENGTH) secrets.push(encoded);
  }
  return { args: resolved, secrets };
}
