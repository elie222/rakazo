import { createContext } from "react";
import type { ArtifactTarget } from "./artifact-open";

/** A saved file opened beside the chat. */
export type OpenedFile = {
  target: ArtifactTarget;
  artifactId: string;
  name: string;
  mimeType: string;
  size: number;
};

/**
 * Opens a file in the panel beside the chat. Absent outside a chat, where a file card falls back
 * to its own preview dialog.
 */
export const FilePreviewPanelContext = createContext<((file: OpenedFile) => void) | null>(null);

/** The file the panel beside the chat shows while it is open on `file`. */
export const OpenedFileContext = createContext<OpenedFile | null>(null);
