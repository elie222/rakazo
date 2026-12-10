import type { MaterializedThreadFile } from "./thread-artifacts.js";

function fileLine(file: MaterializedThreadFile): string {
  return `- ${JSON.stringify(file.name)} (${file.mimeType}, ${file.size} bytes): ${JSON.stringify(file.path)}`;
}

export function currentTurnFilesInstruction(files: readonly MaterializedThreadFile[]): string {
  const ready = files.filter((file) => !file.tooLarge);
  const oversized = files.filter((file) => file.tooLarge);
  const sections: string[] = [];
  if (ready.length) {
    sections.push(
      [
        "Attachments will be copied to these paths when a tool needs the computer. If an image is visible directly in your input, answer from that image without starting the computer. Inspect files not visible in your input with file tools before answering questions about their contents:",
        ...ready.map(fileLine),
      ].join("\n"),
    );
  }
  if (oversized.length) {
    sections.push(
      [
        "These attachments are saved with the message but are too large to copy onto the computer, so you cannot read their contents:",
        ...oversized.map(
          (file) => `- ${JSON.stringify(file.name)} (${file.mimeType}, ${file.size} bytes)`,
        ),
      ].join("\n"),
    );
  }
  return sections.join("\n\n");
}

export function recentThreadFilesInstruction(files: readonly MaterializedThreadFile[]): string {
  if (!files.length) return "";
  return [
    "Files attached earlier in this conversation are also on your computer:",
    ...files.map(fileLine),
  ].join("\n");
}
