import { Buffer } from "node:buffer";
import type { AdapterContext } from "@rakazo/adapter-kit";
import { FILE_ARGUMENTS } from "./mcp-connector.tool-definition.js";

/** The arguments a call sets to a file's path. An empty list attaches nothing. */
export function attachedArguments(args: Record<string, unknown>): unknown[] {
  return [args[FILE_ARGUMENTS] ?? []].flat();
}

/** Replaces each attached path with the file's base64; `files` lets the caller redact an echo. */
export async function resolveFileArguments(
  args: Record<string, unknown>,
  read: AdapterContext["readComputerFile"],
): Promise<{ args: Record<string, unknown>; files: string[] }> {
  const { [FILE_ARGUMENTS]: _, ...sent } = args;
  const files: string[] = [];
  for (const name of new Set(attachedArguments(args).map(String))) {
    const path = sent[name];
    if (typeof path !== "string" || !path)
      throw new Error(`${name} must be set to the path of a file`);
    if (!read) throw new Error("no computer is configured for this bot");
    const encoded = Buffer.from((await read(path)).content).toString("base64");
    sent[name] = encoded;
    // Redacting a shorter value would damage ordinary text in the result.
    if (encoded.length >= 16) files.push(encoded);
  }
  return { args: sent, files };
}
