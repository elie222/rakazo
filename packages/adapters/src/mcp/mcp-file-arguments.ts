import type { AdapterContext } from "@rakazo/adapter-kit";
import { formatFileSize } from "@rakazo/core";
import { sha256Hex } from "@rakazo/core/node/opaque-token";
import { z } from "zod";
import { FILE_ARGUMENTS } from "./mcp-connector.tool-definition.js";

type FileReader = NonNullable<AdapterContext["readComputerFile"]>;

const RequestedFiles = z.array(z.object({ argument: z.string() }));
const PinnedFiles = z.array(
  z.object({ argument: z.string(), size: z.number(), sha256: z.string() }),
);

/**
 * Pins the content of each file a call attaches in its arguments, so the card, the approval and
 * the stored call cover exactly those bytes.
 */
export async function pinFileArguments(
  args: Record<string, unknown>,
  read: FileReader,
  shortPath: (path: string) => string,
  maxTotalBytes: number,
): Promise<Record<string, unknown>> {
  const { [FILE_ARGUMENTS]: given, ...rest } = args;
  const requested = RequestedFiles.safeParse(given ?? []).data;
  if (!requested) throw new Error(`${FILE_ARGUMENTS} must be a list of { "argument": name }.`);
  if (requested.length === 0) return rest;
  const files: z.infer<typeof PinnedFiles> = [];
  let total = 0;
  for (const { argument } of requested) {
    const path = rest[argument];
    if (typeof path !== "string" || !path)
      throw new Error(`Set ${argument} to the path of a file on your computer.`);
    rest[argument] = shortPath(path);
    const { content } = await read(path);
    total += content.byteLength;
    if (total > maxTotalBytes)
      throw new Error(`The files are larger than ${formatFileSize(maxTotalBytes)} together.`);
    files.push({ argument, size: content.byteLength, sha256: sha256Hex(content) });
  }
  return { ...rest, [FILE_ARGUMENTS]: files };
}

/** Splits a pinned call into the files it sends and its other arguments, for the approval card. */
export function splitFileArguments(args: Record<string, unknown>) {
  const files = (PinnedFiles.safeParse(args[FILE_ARGUMENTS]).data ?? []).map((file) => ({
    ...file,
    path: String(args[file.argument]),
  }));
  const sent = new Set([FILE_ARGUMENTS, ...files.map(({ argument }) => argument)]);
  return {
    files,
    rest: files.length
      ? Object.fromEntries(Object.entries(args).filter(([key]) => !sent.has(key)))
      : args,
  };
}

/** Paths of a pinned call's files that differ from the last of the earlier calls, newest first. */
export function changedFilePaths(
  args: Record<string, unknown>,
  earlier: Record<string, unknown>[],
): string[] {
  const sentBefore = earlier.flatMap((call) => splitFileArguments(call).files);
  return splitFileArguments(args)
    .files.filter(({ path, sha256 }) => {
      const last = sentBefore.find((file) => file.path === path);
      return last && last.sha256 !== sha256;
    })
    .map(({ path }) => path);
}

/** Puts each pinned file's base64 in place of its path, or fails when its content has changed. */
export async function withFileContents(
  args: Record<string, unknown>,
  read: FileReader | undefined,
): Promise<Record<string, unknown>> {
  const { [FILE_ARGUMENTS]: given, ...sent } = args;
  if (given === undefined) return args;
  const files = PinnedFiles.safeParse(given).data;
  if (!files || !read) throw new Error("Files can only be attached to a tool call in a chat.");
  for (const { argument, sha256 } of files) {
    const path = String(args[argument]);
    const { content } = await read(path);
    if (sha256Hex(content) !== sha256)
      throw new Error(
        `${path} changed after this call was checked, so nothing was sent. Call the tool again to send the new version.`,
      );
    sent[argument] = Buffer.from(content).toString("base64");
  }
  return sent;
}
