import type { ConnectorCall } from "@rakazo/adapter-kit";
import { FILE_ARGUMENTS } from "./file-arguments.tool-definition.js";

/** A list of files the call cannot send. */
export class FileArgumentError extends Error {}

/**
 * Moves the list of file arguments out of the arguments into the call's own field. A tool that was
 * not offered the list owns an argument of that name, which stays as given.
 */
export function takeFileArguments(call: ConnectorCall): ConnectorCall {
  const offered = call.route?.fileArguments;
  if (!offered || !Object.hasOwn(call.args, FILE_ARGUMENTS)) return call;
  const { [FILE_ARGUMENTS]: listed, ...args } = call.args;
  if (!Array.isArray(listed)) {
    throw new FileArgumentError(`${FILE_ARGUMENTS} must list the arguments that hold a path`);
  }
  for (const name of listed) {
    if (typeof name !== "string" || !offered.includes(name)) {
      throw new FileArgumentError(`${String(name)} is not a string argument of this tool`);
    }
    if (typeof args[name] !== "string" || !args[name]) {
      throw new FileArgumentError(`${name} must be set to the path of a file`);
    }
  }
  return { ...call, args, fileArguments: listed };
}

/** The arguments as the bot wrote them, which is what an approval is stored and matched by. */
export function requestArguments(
  args: Record<string, unknown>,
  fileArguments: string[] | undefined,
): Record<string, unknown> {
  return fileArguments ? { ...args, [FILE_ARGUMENTS]: fileArguments } : args;
}
