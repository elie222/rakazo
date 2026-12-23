import { t } from "@lingui/core/macro";
import { GROK_BOT_EXPORT_MAX_LENGTH } from "@rakazo/contracts";
import type { GrokBotExportBundle, GrokBotExportErrorCode } from "@rakazo/core";
import {
  AGENT_IMPORT_ARCHIVE_LIMITS,
  AgentImportArchiveError,
  GROK_BOT_REPLY_MAX_LENGTH,
  GrokBotExportError,
  grokBotExportJson,
  mergeGrokGroups,
  parseGrokBotBundle,
  readGrokBotArchive,
} from "@rakazo/core";
import { agentImportErrorText, grokBotErrorText } from "@rakazo/i18n/agent-import-errors";
import * as DocumentPicker from "expo-document-picker";
import { File } from "expo-file-system";

/**
 * Picks one or more Grok Bot export files (.zip, .json, .md, .txt) on iOS/Android, reads them
 * with the shared parser/archive limits, and cleans up the picker's temporary cache copies.
 */
export async function pickGrokBotExportFiles(): Promise<GrokBotExportBundle | null> {
  const picked = await DocumentPicker.getDocumentAsync({
    type: [
      "application/zip",
      "application/x-zip-compressed",
      "application/json",
      "text/plain",
      "text/markdown",
      "application/octet-stream",
    ],
    multiple: true,
    copyToCacheDirectory: true,
  });
  const assets = picked.canceled ? [] : (picked.assets ?? []);
  if (assets.length === 0) return null;

  const bots: GrokBotExportBundle["bots"] = [];
  const groups: GrokBotExportBundle["groups"] = [];
  let totalBytes = 0;
  let totalTextBytes = 0;

  try {
    for (const asset of assets) {
      const file = new File(asset.uri);
      const name = (asset.name ?? "").toLowerCase();
      const isZip = name.endsWith(".zip");
      const size = file.size;
      if (
        size > (isZip ? AGENT_IMPORT_ARCHIVE_LIMITS.archiveBytes : GROK_BOT_REPLY_MAX_LENGTH * 4)
      ) {
        throw isZip
          ? new AgentImportArchiveError("too_large")
          : new GrokBotExportError("too_large");
      }
      totalBytes += size;
      if (totalBytes > AGENT_IMPORT_ARCHIVE_LIMITS.archiveBytes) {
        throw new AgentImportArchiveError("too_large");
      }
      if (isZip) {
        const bytes = await file.bytes();
        const bundle = readGrokBotArchive(bytes, undefined, { requireBots: false });
        bots.push(...bundle.bots);
        groups.push(...bundle.groups);
      } else {
        totalTextBytes += size;
        if (totalTextBytes > GROK_BOT_REPLY_MAX_LENGTH * 4) {
          throw new GrokBotExportError("too_large");
        }
        const text = await file.text();
        const bundle = parseGrokBotBundle(text, { requireBots: false });
        bots.push(...bundle.bots);
        groups.push(...bundle.groups);
      }
    }
  } finally {
    // Delete every cached picker copy even if an earlier asset fails validation or parsing.
    for (const asset of assets) {
      try {
        new File(asset.uri).delete();
      } catch {
        // Already gone; the cache is the system's to clear.
      }
    }
  }

  if (bots.length === 0) throw new GrokBotExportError("not_export");
  // Re-merge split bot parts and deduplicate groups across multiple chosen files.
  const merged = parseGrokBotBundle(bots.map(grokBotExportJson).join("\n\n"));
  const mergedGroups = mergeGrokGroups(groups);
  return {
    bots: merged.bots,
    groups: mergedGroups.length > 0 ? mergedGroups : merged.groups,
  };
}

export function grokImportArchiveErrorText(error: unknown): string | undefined {
  if (error instanceof AgentImportArchiveError) {
    return error.reason === "too_large"
      ? t`These files are too large to import.`
      : t`This backup could not be read.`;
  }
  if (error instanceof GrokBotExportError) {
    return grokExportErrorText(error.code);
  }
  return agentImportErrorText(error);
}

export function grokExportErrorText(code: GrokBotExportErrorCode): string {
  return code === "not_export"
    ? t`That isn't a Grok Bot export. Choose the .zip or paste the Bot's whole reply.`
    : grokBotErrorText(code);
}

export function isWithinGrokExportLimit(content: string): boolean {
  return content.length <= GROK_BOT_EXPORT_MAX_LENGTH;
}
