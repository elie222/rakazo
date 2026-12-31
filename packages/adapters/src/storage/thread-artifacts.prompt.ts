import { shellQuote } from "@rakazo/core";
import type { MaterializedThreadFile } from "./thread-artifacts.js";

function fileLine(file: MaterializedThreadFile, maxFileBytes: number): string {
  const location =
    file.size > maxFileBytes
      ? "not copied, too large for this computer"
      : JSON.stringify(file.path);
  return `- ${JSON.stringify(file.name)} (${file.mimeType}, ${file.size} bytes): ${location}`;
}

export function currentTurnFilesInstruction(
  files: readonly MaterializedThreadFile[],
  maxFileBytes = Number.POSITIVE_INFINITY,
): string {
  if (!files.length) return "";
  return [
    "Attachments will be copied to these paths when a tool needs the computer. If an image is visible directly in your input, answer from that image without starting the computer. Inspect files not visible in your input with file tools before answering questions about their contents:",
    ...files.map((file) => fileLine(file, maxFileBytes)),
  ].join("\n");
}

/** Use the materialized path, never the sender's display name, in a shell example. */
export function pdfTextInstruction(
  files: readonly MaterializedThreadFile[],
  tools: readonly { name: string }[],
  maxFileBytes = Number.POSITIVE_INFINITY,
): string {
  if (!files.length || !tools.some((tool) => tool.name === "shell")) return "";
  const commands = files
    .filter((file) => file.mimeType === "application/pdf" && file.size <= maxFileBytes)
    .map((file) => `pdftotext -f 1 -l 1 -layout ${shellQuote(file.path)} -`);
  if (!commands.length) return "";
  return [
    "For PDF text, use the bot computer's shell with pdftotext if installed. Read stdout directly without read_file or an intermediate file. Adjust the page range for the task and continue as needed. Empty output may mean scanned pages.",
    ...commands,
  ].join("\n");
}

export function recentThreadFilesInstruction(
  files: readonly MaterializedThreadFile[],
  maxFileBytes = Number.POSITIVE_INFINITY,
): string {
  if (!files.length) return "";
  return [
    "Files attached earlier in this conversation are also on your computer:",
    ...files.map((file) => fileLine(file, maxFileBytes)),
  ].join("\n");
}
