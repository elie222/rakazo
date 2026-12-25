import { Buffer } from "node:buffer";
import type { ComputerFile, ComputerFiles, ConnectorCall } from "@rakazo/adapter-kit";
import { COMPUTER_FILE_MAX_BYTES } from "@rakazo/adapter-kit";
import { readComputerFiles } from "../computers/read-computer-files.js";
import { FileArgumentError } from "../integrations/file-arguments.js";

/** Below this an encoded file is too short to redact from a result without mangling it. */
const MIN_REDACTED_LENGTH = 16;

const fileArgumentsOf = (call: ConnectorCall) => [...new Set(call.fileArguments)];

/** The files a call sends, one for each argument it names. */
export function mcpComputerFiles(call: ConnectorCall): ComputerFiles | undefined {
  const paths = fileArgumentsOf(call).map((name) => call.args[name] as string);
  return paths.length ? { paths, maxTotalBytes: COMPUTER_FILE_MAX_BYTES } : undefined;
}

/**
 * Replaces the path in each argument the call names with that file's base64 for the server. The
 * model, the approval card and the stored call only ever hold the path; `secrets` lets the caller
 * keep the base64 out of what comes back.
 */
export async function resolveFileArguments(
  call: ConnectorCall,
  read: ((path: string) => Promise<ComputerFile>) | undefined,
): Promise<{ args: Record<string, unknown>; secrets: string[] }> {
  const files = mcpComputerFiles(call);
  if (!files) return { args: call.args, secrets: [] };
  if (!read) throw new FileArgumentError("no computer is configured for this bot");
  const encoded: string[] = [];
  for await (const result of readComputerFiles(files, read)) {
    if ("error" in result) throw new FileArgumentError(result.error);
    encoded.push(Buffer.from(result.file.content).toString("base64"));
  }
  return {
    args: {
      ...call.args,
      ...Object.fromEntries(fileArgumentsOf(call).map((name, index) => [name, encoded[index]])),
    },
    secrets: encoded.filter((content) => content.length >= MIN_REDACTED_LENGTH),
  };
}
