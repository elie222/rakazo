import type { AgentImportManyInput, Bot, Group } from "@rakazo/contracts";
import {
  AGENT_IMPORT_MAX_BATCH,
  AGENT_IMPORT_MAX_FILE_LENGTH,
  AGENT_IMPORT_MAX_PATH_LENGTH,
  AGENT_IMPORT_MAX_WORKSPACE_FILE_BYTES,
  AGENT_IMPORT_MAX_WORKSPACE_FILES,
  GROK_BOT_EXPORT_MAX_LENGTH,
  GROUP_MEMBER_MAX,
  GROUP_MEMBER_MIN,
} from "@rakazo/contracts";
import type { AgentImportArchiveLimits } from "./archive.js";
import {
  AGENT_IMPORT_ARCHIVE_LIMITS,
  AgentImportArchiveError,
  openAgentImportArchive,
  safeArchivePath,
} from "./archive.js";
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
  ".browser-profiles",
  ".ds_store",
  "__macosx",
]);

const CREDENTIAL_BASENAME =
  /^(?:\.env(?:\..+)?|.*\.env|(?:auth(?:[-_]?profiles?)?|credentials?|secrets?|tokens?|api[-_]?keys?)\.(?:json|ya?ml|toml|txt|ini|cfg|conf|env)|service[-_]?account.*\.json|application_default_credentials\.json|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?|\.(?:npmrc|netrc|pypirc|pgpass|htpasswd|dockercfg|git-credentials))$/i;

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
  // Root dotfiles/dot-directories hold computer and browser state, never portable workspace files.
  if (segments[0]!.startsWith(".")) return null;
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
  if (
    !safeTarget ||
    isCredentialWorkspacePath(safeTarget) ||
    isCredentialWorkspacePath(archivePath)
  ) {
    return null;
  }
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

const MAX_BOT_ARCHIVE_WORKSPACE_BYTES = 512 * 1024;

function isWorkspaceJsonPath(path: string): boolean {
  const segments = path.split("/");
  const head = (segments[0] ?? "").toLowerCase();
  const name = (segments.at(-1) ?? "").toLowerCase();
  if (name.startsWith("grok-bot-export")) return false;
  if (head === "workspace" || head === "files") return true;
  if (head === "bots" && (segments[2] ?? "").toLowerCase() === "workspace") return true;
  return false;
}

/**
 * Reads a Grok Bot .zip archive on the client (web or mobile), merging split bot exports,
 * preserving explicit groups, and resolving safe non-credential workspace files per bot.
 */
export function readGrokBotArchive(
  data: Uint8Array,
  limits: AgentImportArchiveLimits = AGENT_IMPORT_ARCHIVE_LIMITS,
  { requireBots = true } = {},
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
    const lowerName = name.toLowerCase();
    if (
      !lowerName.endsWith(".json") ||
      name.startsWith(".") ||
      path.includes("__MACOSX/") ||
      isWorkspaceJsonPath(path)
    ) {
      continue;
    }
    const namedExport = lowerName.startsWith("grok-bot-export");
    try {
      const bundle = parseGrokBotBundle(archive.read(path), { requireBots: false });
      if (bundle.bots.length > 0 || bundle.groups.length > 0) {
        exportPaths.add(path);
        rawBots.push(...bundle.bots);
        rawGroups.push(...bundle.groups);
      }
    } catch (err) {
      if (err instanceof GrokBotExportError) {
        if (err.code === "not_export") continue;
        if (!namedExport && (err.code === "cut_off" || err.code === "too_large")) continue;
      }
      if (!namedExport && err instanceof AgentImportArchiveError) continue;
      throw err;
    }
  }
  const bots = mergeGrokBots(rawBots);
  const groups = mergeGrokGroups(rawGroups);
  if (requireBots && bots.length === 0) throw new GrokBotExportError("not_export");

  const archivePathSet = new Set(archive.paths);
  // Match unique exact export_id first so duplicate or case-distinct IDs never misroute files.
  const exportIdCounts = new Map<string, number>();
  const slugCounts = new Map<string, number>();
  for (const bot of bots) {
    if (bot.exportId) exportIdCounts.set(bot.exportId, (exportIdCounts.get(bot.exportId) ?? 0) + 1);
    const s = slug(bot.name);
    if (s) slugCounts.set(s, (slugCounts.get(s) ?? 0) + 1);
  }
  const botByExportId = new Map<string, number>();
  const botBySlug = new Map<string, number>();
  bots.forEach((bot, index) => {
    if (bot.exportId && exportIdCounts.get(bot.exportId) === 1) {
      botByExportId.set(bot.exportId, index);
    }
    const s = slug(bot.name);
    if (s && slugCounts.get(s) === 1 && !botBySlug.has(s)) {
      botBySlug.set(s, index);
    }
  });
  const matchBotFolder = (folder: string): number | undefined =>
    exportIdCounts.has(folder) ? botByExportId.get(folder) : botBySlug.get(slug(folder));

  const resolvedPerBot = bots.map(() => new Map<string, GrokBotWorkspaceFile>());
  const workspaceBytesPerBot = bots.map(() => 0);
  const addWorkspaceFile = (botIndex: number, targetPath: string, content: string) => {
    const map = resolvedPerBot[botIndex]!;
    if (map.size >= AGENT_IMPORT_MAX_WORKSPACE_FILES) return;
    const safeTarget = isSafeWorkspaceImportPath(targetPath);
    if (!safeTarget || isCredentialWorkspacePath(safeTarget) || looksLikeCredential(content)) {
      return;
    }
    const bytes = utf8ByteLength(content);
    if (workspaceBytesPerBot[botIndex]! + bytes > MAX_BOT_ARCHIVE_WORKSPACE_BYTES) return;
    const key = safeTarget.toLowerCase();
    if (!map.has(key)) {
      map.set(key, { path: safeTarget, content });
      workspaceBytesPerBot[botIndex] = workspaceBytesPerBot[botIndex]! + bytes;
    }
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
        const matched = matchBotFolder(segments[1] ?? "");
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
      const matched = matchBotFolder(segments[1] ?? "");
      if (matched !== undefined) {
        botIndex = matched;
        const rest = segments.slice(2);
        relative =
          (rest[0] ?? "").toLowerCase() === "workspace" ? rest.slice(1).join("/") : rest.join("/");
      }
    }
    if (botIndex === undefined || !relative) continue;
    const safeRelative = isSafeWorkspaceImportPath(relative);
    if (!safeRelative || resolvedPerBot[botIndex]!.has(safeRelative.toLowerCase())) continue;
    const content = readSafeArchiveWorkspaceText(archive, path, safeRelative);
    if (content !== null) addWorkspaceFile(botIndex, safeRelative, content);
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
  restored?: { bots: ReadonlyMap<string, Bot>; groups: ReadonlyMap<string, Group> },
): ResolvedGrokBotGroup[] {
  const byExportId = new Map<string, { id: string; name: string }[]>();
  const byName = new Map<string, { id: string; name: string }[]>();
  for (const bot of bots) {
    if (bot.exportId) {
      const existing = byExportId.get(bot.exportId) ?? [];
      existing.push({ id: bot.id, name: bot.name });
      byExportId.set(bot.exportId, existing);
    }
    const nameKey = bot.name.toLowerCase();
    const existing = byName.get(nameKey) ?? [];
    existing.push({ id: bot.id, name: bot.name });
    byName.set(nameKey, existing);
  }
  return groups.map((group, index) => {
    const key = group.exportId
      ? `id:${group.exportId}`
      : `group:${index}:${group.name.toLowerCase()}`;
    const restoredGroup = restored?.groups.get(key);
    const matchedRowIds: string[] = [];
    const seenRows = new Set<string>();
    const importedBotIds: string[] = [];
    const notImportedNames: string[] = [];
    const missingMembers: string[] = [];
    const ambiguousMembers: string[] = [];
    for (const ref of group.members) {
      const byId = byExportId.get(ref) ?? [];
      let target: { id: string; name: string } | undefined;
      if (byId.length === 1) {
        target = byId[0];
      } else if (byId.length > 1) {
        ambiguousMembers.push(ref);
        continue;
      } else {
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
      // A later batch can import a bot without changing membership in an earlier group.
      const created = restoredGroup
        ? restored?.bots.get(target.id)
        : selectedOrCreated.get(target.id);
      if (
        created &&
        (!restoredGroup || restoredGroup.members.some((member) => member.botId === created.id))
      )
        importedBotIds.push(created.id);
      else notImportedNames.push(target.name);
    }
    const status: ResolvedGrokBotGroup["status"] =
      importedBotIds.length < GROUP_MEMBER_MIN
        ? "too_few_members"
        : importedBotIds.length > GROUP_MEMBER_MAX
          ? "too_many_members"
          : "ready";
    return {
      key,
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

type GroupRestoreRpcResult = { group: Group } | { error: string; data?: Record<string, unknown> };

type BotImportResult = { bot: Bot } | { error: string; data?: Record<string, unknown> };

/** Keep acknowledged rows across retries, including when a later group request fails. */
export async function importBotBatch(options: {
  sent: readonly { id: string; content: string }[];
  path: string;
  keyFor: (id: string) => string;
  importBots: (input: AgentImportManyInput) => Promise<BotImportResult[]>;
  groups: readonly GrokBotGroup[];
  bots: readonly { id: string; exportId?: string; name: string }[];
  createdBots: ReadonlyMap<string, Bot>;
  existingCreatedGroups: ReadonlyMap<string, Group>;
  selectedGroupKeys: ReadonlySet<string>;
  importGroups: (groups: { name: string; botIds: string[] }[]) => Promise<GroupRestoreRpcResult[]>;
}) {
  const createdBots = new Map(options.createdBots);
  const botResults = options.sent.length
    ? await options.importBots({
        agents: options.sent.map(({ id, content }) => ({
          importKey: options.keyFor(id),
          files: [{ path: options.path, content }],
        })),
      })
    : [];
  botResults.forEach((result, index) => {
    if ("bot" in result) createdBots.set(options.sent[index]!.id, result.bot);
  });
  const createdGroups = new Map(options.existingCreatedGroups);
  const failedGroups = new Map<
    string,
    {
      kind: "too_few" | "too_many" | "rpc";
      result?: { error: string; data?: Record<string, unknown> };
    }
  >();
  const allGroups = resolveGrokBotGroups(options.groups, options.bots, createdBots);
  // A retry may import a previously missing bot without adding it to an already created group.
  const progress = () => ({
    createdBots,
    botResults,
    createdGroups,
    failedGroups,
    hadPartialGroup: allGroups.some((group) => {
      const created = createdGroups.get(group.key);
      return (
        created &&
        (group.notImportedNames.length > 0 ||
          group.missingMembers.length > 0 ||
          group.ambiguousMembers.length > 0 ||
          group.importedBotIds.some((id) => !created.members.some((member) => member.botId === id)))
      );
    }),
  });
  if (!options.selectedGroupKeys.size) return { ...progress(), kind: "skipped" as const };
  const resolvedGroups = allGroups.filter(
    (group) => options.selectedGroupKeys.has(group.key) && !createdGroups.has(group.key),
  );
  for (const group of resolvedGroups) {
    if (group.status === "too_few_members") failedGroups.set(group.key, { kind: "too_few" });
    else if (group.status === "too_many_members") failedGroups.set(group.key, { kind: "too_many" });
  }
  const readyGroups = resolvedGroups.filter((group) => group.status === "ready");
  for (let start = 0; start < readyGroups.length; start += AGENT_IMPORT_MAX_BATCH) {
    const chunk = readyGroups.slice(start, start + AGENT_IMPORT_MAX_BATCH);
    let results: GroupRestoreRpcResult[];
    try {
      results = await options.importGroups(
        chunk.map((group) => ({ name: group.name, botIds: group.importedBotIds })),
      );
    } catch (error) {
      return { ...progress(), kind: "interrupted" as const, error };
    }
    results.forEach((result, index) => {
      const group = chunk[index]!;
      if ("group" in result) {
        createdGroups.set(group.key, result.group);
      } else {
        failedGroups.set(group.key, { kind: "rpc", result });
      }
    });
  }
  return { ...progress(), kind: "finished" as const };
}
