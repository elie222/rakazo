import type { AutobotsBotImport } from "@autobots/contracts";
import { AGENT_IMPORT_MAX_FILES, AutobotsBotImportSchema } from "@autobots/contracts";
import { isRecord } from "../primitives/records.js";
import { GrokBotExportError } from "./bot-export-error.js";

export { GrokBotExportError };

function parseExportJson(source: string): unknown {
  try {
    return JSON.parse(source);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

/**
 * A bot's Export file, read on the device: only what an import uses is kept, and whether the
 * export also had workspace files or chat history.
 */
export function readAutobotsBotExport(source: string): AutobotsBotImport {
  const document = parseExportJson(source.replace(/^\uFEFF/, ""));
  if (
    !isRecord(document) ||
    !isRecord(document.bot) ||
    !Array.isArray(document.memory) ||
    !Array.isArray(document.routines)
  ) {
    throw new GrokBotExportError("not_export");
  }
  if (typeof document.version === "number" && document.version > 1) {
    throw new GrokBotExportError("newer_version");
  }
  if (Math.max(document.memory.length, document.routines.length) > AGENT_IMPORT_MAX_FILES) {
    throw new GrokBotExportError("too_large");
  }
  const leftOut = (["files", "history"] as const).filter((key) => {
    const items = document[key];
    return Array.isArray(items) && items.length > 0;
  });
  const parsed = AutobotsBotImportSchema.safeParse({ ...document, leftOut });
  if (!parsed.success) throw new GrokBotExportError("not_export");
  return parsed.data;
}

export function readAutobotsBotImportJson(source: string): AutobotsBotImport | null {
  const parsed = AutobotsBotImportSchema.safeParse(parseExportJson(source));
  return parsed.success ? parsed.data : null;
}
