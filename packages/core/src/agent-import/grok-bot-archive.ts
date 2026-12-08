import {
  AGENT_IMPORT_MAX_FILE_LENGTH,
  AGENT_IMPORT_MAX_PATH_LENGTH,
  AGENT_IMPORT_MAX_WORKSPACE_FILE_BYTES,
  AGENT_IMPORT_MAX_WORKSPACE_FILES,
  GROK_BOT_EXPORT_MAX_LENGTH,
  GROUP_MEMBER_MAX,
  GROUP_MEMBER_MIN,
} from "@rakazo/contracts";
import type { AgentImportArchiveLimits } from "./archive.js";
import { AGENT_IMPORT_ARCHIVE_LIMITS, openAgentImportArchive, safeArchivePath } from "./archive.js";
import { GrokBotExportError } from "./bot-export-error.js";
import { looksLikeCredential } from "./credentials.js";
import type {
  GrokBot,
  GrokBotExportBundle,
  GrokBotGroup,
  GrokBotWorkspaceFile,
} from "./grok-bot.js";
import {
  GROK_BOT_REPLY_MAX_LENGTH,
  mergeGrokBots,
  mergeGrokGroups,
  parseGrokBotBundle,
} from "./grok-bot.js";
import { isPrivatePath } from "./types.js";

const SYSTEM_DOT_SEGMENTS = new Set([
  ".env",
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".git",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".pgpass",
  ".htpasswd",
  ".dockercfg",
  ".git-credentials",
  ".config",
  ".credentials",
  ".secrets",
  ".ds_store",
  "__macosx",
]);

const CREDENTIAL_BASENAME =
  /^(?:\.env(?:\..+)?|.*\.env|(?:auth|credentials?|secrets?|tokens?|api[-_]?keys?)\.(?:json|ya?ml|toml|txt|ini|cfg|conf|env)|service[-_]?account.*\.json|application_default_credentials\.json|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?|\.(?:npmrc|netrc|pypirc|pgpass|htpasswd|dockercfg|git-credentials))$/i;

const CREDENTIAL_EXTENSION = /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ovpn|crt|cer|der)$/i;

/**
 * Normalizes a workspace file path for import, or returns null when it is unsafe or points at
 * system/hidden metadata folders.
 */
export function isSafeWorkspaceImportPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > AGENT_IMPORT_MAX_PATH_LENGTH) return null;
  if (trimmed.includes("\0") || trimmed.includes("\\") || trimmed.startsWith("/")) return null;
  if (/^[A-Za-z]:/.test(trimmed)) return null;
  if (trimmed.endsWith("/")) return null;
  const segments = trimmed.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null;
  }
  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (SYSTEM_DOT_SEGMENTS.has(lower) || lower.startsWith(".env.")) return null;
  }
  return segments.join("/");
}

/** Whether a workspace path names a credential, key, or private state file. */
export function isCredentialWorkspacePath(path: string): boolean {
  const normalized = path.replace(/^\/+/, "");
  if (isPrivatePath(normalized)) return true;
  if (looksLikeCredential(normalized)) return true;
  const segments = normalized.split("/");
  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (SYSTEM_DOT_SEGMENTS.has(lower) || lower.startsWith(".env.")) return true;
  }
  const name = segments.at(-1) ?? "";
  return CREDENTIAL_BASENAME.test(name) || CREDENTIAL_EXTENSION.test(name);
}

const utf8Encoder = new TextEncoder();
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

function slug(value: string): string {
  return value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
}

function readSafeArchiveWorkspaceText(
  archive: ReturnType<typeof openAgentImportArchive>,
  archivePath: string,
  targetPath: string,
): string | null {
  const safeTarget = isSafeWorkspaceImportPath(targetPath);
  if (!safeTarget || isCredentialWorkspacePath(safeTarget)) return null;
  const size = archive.size(archivePath);
  if (size === undefined || size > AGENT_IMPORT_MAX_WORKSPACE_FILE_BYTES) return null;
  let bytes: Uint8Array;
  try {
    bytes = archive.readBytes(archivePath);
  } catch {
    return null;
  }
  if (bytes.byteLength > AGENT_IMPORT_MAX_WORKSPACE_FILE_BYTES) return null;
  let text: string;
  try {
    text = strictUtf8.decode(bytes);
  } catch {
    return null;
  }
  if (text.includes("\0") || text.length > AGENT_IMPORT_MAX_FILE_LENGTH) return null;
  if (looksLikeCredential(text)) return null;
  return text;
}

/**
 * Reads a Grok Bot .zip archive on the client (web or mobile), merging split bot exports,
 * preserving explicit groups, and resolving safe non-credential workspace files per bot.
 */
export function readGrokBotArchive(
  data: Uint8Array,
  limits: AgentImportArchiveLimits = AGENT_IMPORT_ARCHIVE_LIMITS,
): GrokBotExportBundle {
  const archive = openAgentImportArchive(
    data,
    {
      ...limits,
      fileBytes: GROK_BOT_EXPORT_MAX_LENGTH * 4,
      readBytes: GROK_BOT_REPLY_MAX_LENGTH * 4,
    },
    { findHome: false, keepTexts: false, keepUnsupported: true },
  );
  const exportPaths = new Set<string>();
  const rawBots: GrokBot[] = [];
  const rawGroups: GrokBotGroup[] = [];
  for (const path of archive.paths) {
    const name = path.split("/").at(-1) ?? "";
    if (
      !name.toLowerCase().endsWith(".json") ||
      name.startsWith(".") ||
      path.includes("__MACOSX/")
    ) {
      continue;
    }
    try {
      const bundle = parseGrokBotBundle(archive.read(path), { requireBots: false });
      if (bundle.bots.length > 0 || bundle.groups.length > 0) {
        exportPaths.add(path);
        rawBots.push(...bundle.bots);
        rawGroups.push(...bundle.groups);
      }
    } catch (err) {
      if (err instanceof GrokBotExportError && err.code === "not_export") continue;
      throw err;
    }
  }
  const bots = mergeGrokBots(rawBots);
  const groups = mergeGrokGroups(rawGroups);
  if (bots.length === 0) throw new GrokBotExportError("not_export");

  const archivePathSet = new Set(archive.paths);
  const botByKey = new Map<string, number>();
  const slugCounts = new Map<string, number>();
  for (const bot of bots) {
    const s = slug(bot.name);
    if (s) slugCounts.set(s, (slugCounts.get(s) ?? 0) + 1);
  }
  bots.forEach((bot, index) => {
    if (bot.exportId) botByKey.set(bot.exportId.toLowerCase(), index);
    const s = slug(bot.name);
    if (s && slugCounts.get(s) === 1 && !botByKey.has(s)) {
      botByKey.set(s, index);
    }
  });

  const resolvedPerBot = bots.map(() => new Map<string, GrokBotWorkspaceFile>());
  const addWorkspaceFile = (botIndex: number, targetPath: string, content: string) => {
    const map = resolvedPerBot[botIndex]!;
    if (map.size >= AGENT_IMPORT_MAX_WORKSPACE_FILES) return;
    const safeTarget = isSafeWorkspaceImportPath(targetPath);
    if (!safeTarget || isCredentialWorkspacePath(safeTarget) || looksLikeCredential(content)) {
      return;
    }
    const key = safeTarget.toLowerCase();
    if (!map.has(key)) map.set(key, { path: safeTarget, content });
  };

  bots.forEach((bot, index) => {
    for (const file of bot.workspaceFiles ?? []) {
      if (file.archivePath) {
        let normalizedArchive: string | null = null;
        try {
          normalizedArchive = safeArchivePath(file.archivePath);
        } catch {
          continue;
        }
        if (!normalizedArchive || !archivePathSet.has(normalizedArchive)) continue;
        const content = readSafeArchiveWorkspaceText(archive, normalizedArchive, file.path);
        if (content !== null) addWorkspaceFile(index, file.path, content);
      } else if (
        file.content.length <= AGENT_IMPORT_MAX_FILE_LENGTH &&
        utf8ByteLength(file.content) <= AGENT_IMPORT_MAX_WORKSPACE_FILE_BYTES &&
        !file.content.includes("\0")
      ) {
        addWorkspaceFile(index, file.path, file.content);
      }
    }
  });

  for (const path of archive.paths) {
    if (exportPaths.has(path) || path.includes("__MACOSX/")) continue;
    const segments = path.split("/");
    const head = (segments[0] ?? "").toLowerCase();
    let botIndex: number | undefined;
    let relative: string | null = null;
    if (head === "workspace" || head === "files") {
      if (segments.length >= 3) {
        const matched = botByKey.get((segments[1] ?? "").toLowerCase());
        if (matched !== undefined) {
          botIndex = matched;
          relative = segments.slice(2).join("/");
        }
      }
      if (botIndex === undefined && bots.length === 1 && segments.length >= 2) {
        botIndex = 0;
        relative = segments.slice(1).join("/");
      }
    } else if (head === "bots" && segments.length >= 3) {
      const matched = botByKey.get((segments[1] ?? "").toLowerCase());
      if (matched !== undefined) {
        botIndex = matched;
        const rest = segments.slice(2);
        relative =
          (rest[0] ?? "").toLowerCase() === "workspace" ? rest.slice(1).join("/") : rest.join("/");
      }
    }
    if (botIndex === undefined || !relative) continue;
    const content = readSafeArchiveWorkspaceText(archive, path, relative);
    if (content !== null) addWorkspaceFile(botIndex, relative, content);
  }

  return {
    bots: bots.map((bot, index) => {
      const files = [...resolvedPerBot[index]!.values()];
      return files.length > 0
        ? { ...bot, workspaceFiles: files }
        : { ...bot, workspaceFiles: undefined };
    }),
    groups,
  };
}

export type ResolvedGrokBotGroup = {
  key: string;
  exportId?: string;
  name: string;
  matchedRowIds: string[];
  importedBotIds: string[];
  notImportedNames: string[];
  missingMembers: string[];
  ambiguousMembers: string[];
  status: "ready" | "too_few_members" | "too_many_members";
};

/**
 * Resolves explicit archive groups against the bots in the export and the bots selected/imported.
 * Group membership is derived ONLY from explicit `group.members` references.
 */
export function resolveGrokBotGroups(
  groups: readonly GrokBotGroup[],
  bots: readonly { id: string; exportId?: string; name: string }[],
  selectedOrCreated: ReadonlyMap<string, { id: string; name: string }>,
): ResolvedGrokBotGroup[] {
  const byExportId = new Map<string, { id: string; name: string }>();
  const byName = new Map<string, { id: string; name: string }[]>();
  for (const bot of bots) {
    if (bot.exportId) byExportId.set(bot.exportId, { id: bot.id, name: bot.name });
    const nameKey = bot.name.toLowerCase();
    const existing = byName.get(nameKey) ?? [];
    existing.push({ id: bot.id, name: bot.name });
    byName.set(nameKey, existing);
  }
  return groups.map((group, index) => {
    const matchedRowIds: string[] = [];
    const seenRows = new Set<string>();
    const importedBotIds: string[] = [];
    const notImportedNames: string[] = [];
    const missingMembers: string[] = [];
    const ambiguousMembers: string[] = [];
    for (const ref of group.members) {
      let target = byExportId.get(ref);
      if (!target) {
        const named = byName.get(ref.toLowerCase()) ?? [];
        if (named.length === 1) target = named[0];
        else if (named.length > 1) {
          ambiguousMembers.push(ref);
          continue;
        }
      }
      if (!target) {
        missingMembers.push(ref);
        continue;
      }
      if (seenRows.has(target.id)) continue;
      seenRows.add(target.id);
      matchedRowIds.push(target.id);
      const created = selectedOrCreated.get(target.id);
      if (created) importedBotIds.push(created.id);
      else notImportedNames.push(target.name);
    }
    const status: ResolvedGrokBotGroup["status"] =
      importedBotIds.length < GROUP_MEMBER_MIN
        ? "too_few_members"
        : importedBotIds.length > GROUP_MEMBER_MAX
          ? "too_many_members"
          : "ready";
    return {
      key: group.exportId ? `id:${group.exportId}` : `group:${index}:${group.name.toLowerCase()}`,
      exportId: group.exportId,
      name: group.name,
      matchedRowIds,
      importedBotIds,
      notImportedNames,
      missingMembers,
      ambiguousMembers,
      status,
    };
  });
}
