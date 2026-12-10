import type { ConnectorTool } from "@rakazo/adapter-kit";

export const SPACE_FILE_LIST_LIMIT = 30;
export const SPACE_FILE_NOT_FOUND = "No file with this id in this Space.";
export const SPACE_FILE_LINKS_UNAVAILABLE = "Download links are unavailable here.";
export const SPACE_FILE_STORAGE_UNAVAILABLE = "File storage is unavailable.";
export const spaceFileTooLargeError = (limitLabel: string) =>
  `This file is over the ${limitLabel} limit.`;
export const SPACE_FILE_TOOL_NAMES = [
  "list_space_files",
  "open_space_file",
  "share_file_link",
  "stop_file_link",
] as const;

const artifactId = {
  type: "string",
  minLength: 1,
  description: "id from list_space_files or attach_file.",
};

/** Files in the Space that other bots or people put there, and public links for files. */
export const spaceFileTools: ConnectorTool[] = [
  {
    name: "list_space_files",
    description: `List files in this Space, newest first, with the bot that made each. Pass query to match names. At most ${SPACE_FILE_LIST_LIMIT} are returned.`,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 200 },
        bot_id: { type: "string", description: "Only files this bot made." },
      },
    },
    readOnly: true,
  },
  {
    name: "open_space_file",
    description:
      "Copy a file from this Space to your computer's attachments folder and return its path. Newest version.",
    inputSchema: {
      type: "object",
      properties: { artifact_id: artifactId },
      required: ["artifact_id"],
    },
  },
  {
    name: "share_file_link",
    description:
      "Make a public download link for a file: anyone holding it can download the newest version without signing in. Returns the url; post it in chat or a linked messaging app.",
    inputSchema: {
      type: "object",
      properties: { artifact_id: artifactId },
      required: ["artifact_id"],
    },
    readOnly: false,
  },
  {
    name: "stop_file_link",
    description: "Turn off a file's public download link.",
    inputSchema: {
      type: "object",
      properties: { artifact_id: artifactId },
      required: ["artifact_id"],
    },
    readOnly: false,
  },
];
