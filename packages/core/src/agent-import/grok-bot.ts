// Reads the grok-bot-export v1 document a Grok Bot writes about itself. The export prompt,
// reply repairs and export reading adapt OpenMausBot (Apache-2.0), which adapts Hermes'
// agent-importers plugin (MIT); see NOTICE. Exports written for either import here.
import type {
  AgentImportLeftover,
  AgentImportMemory,
  AgentImportSkill,
  AgentImportWorkspaceFile,
} from "@rakazo/contracts";
import {
  AGENT_IMPORT_MAX_FILE_LENGTH,
  AGENT_IMPORT_MAX_TOTAL_LENGTH,
  AGENT_IMPORT_MAX_WORKSPACE_FILE_BYTES,
  AGENT_IMPORT_MAX_WORKSPACE_FILES,
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  GROUP_NAME_MAX_LENGTH,
  THREAD_MESSAGE_TEXT_MAX_LENGTH,
} from "@rakazo/contracts";
import JSON5 from "json5";
import { messagingProviderNamed } from "../messaging/messaging-providers.js";
import { isRecord } from "../primitives/records.js";
import { nextCronDateAcrossStrict } from "../routines/schedule.js";
import { buildSkillMd, parseSkillMd } from "../skills/agent-skill.js";
import { GrokBotExportError } from "./bot-export-error.js";
import { looksLikeCredential } from "./credentials.js";
import {
  isCredentialWorkspacePath,
  isSafeWorkspaceImportPath,
  utf8ByteLength,
} from "./grok-bot-archive.js";
import type { AgentImportParse } from "./types.js";
import {
  agentImportLeftoverMessages,
  freeName,
  memoryItem,
  renameSkillMd,
  skillItem,
} from "./types.js";

export const GROK_BOT_EXPORT_FORMAT = "grok-bot-export";
/** Raw pasted reply or chosen files, before one Bot is picked. */
export const GROK_BOT_REPLY_MAX_LENGTH = AGENT_IMPORT_MAX_TOTAL_LENGTH;

export type { GrokBotExportErrorCode } from "./bot-export-error.js";
export { GrokBotExportError } from "./bot-export-error.js";

export type GrokBotSkill = { name: string; description: string; instructions: string };
export type GrokBotRoutine = {
  name: string;
  instruction: string;
  trigger: string;
  cron: string;
  when: string;
  timeZone: string;
  skills: string[];
  details: string;
};
export type GrokBotApp = { name: string; mcpUrl: string; transport: string; headerNames: string[] };
export type GrokBotWorkspaceFile = {
  path: string;
  content: string;
  /** Optional relative path inside a .zip archive, resolved before sending to the server. */
  archivePath?: string;
};
export type GrokBotGroup = {
  exportId?: string;
  name: string;
  /** Explicit member references (bot export_id or exact bot name) from the archive. */
  members: string[];
};
export type GrokBot = {
  exportId?: string;
  name: string;
  title: string;
  description: string;
  instructions: string;
  memories: string[];
  userFacts: string[];
  skills: GrokBotSkill[];
  routines: GrokBotRoutine[];
  apps: GrokBotApp[];
  workspaceFiles?: GrokBotWorkspaceFile[];
};
export type GrokBotExportBundle = {
  bots: GrokBot[];
  groups: GrokBotGroup[];
};

type Json = Record<string, unknown>;

const text = (value: unknown): string =>
  typeof value === "string"
    ? value.trim()
    : typeof value === "number" && Number.isFinite(value)
      ? String(value)
      : "";
const first = (...values: unknown[]) => values.map(text).find(Boolean) ?? "";
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const strings = (value: unknown) =>
  list(value)
    .map((item) => (isRecord(item) ? first(item.text, item.content, item.name) : text(item)))
    .filter(Boolean);

/** Control and line-separator characters become spaces; whitespace collapses. */
function oneLine(value: string): string {
  let out = "";
  for (const char of value) {
    const code = char.charCodeAt(0);
    const control = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    out += control || code === 0x2028 || code === 0x2029 ? " " : char;
  }
  return out.replace(/\s+/g, " ").trim();
}

const BOT_FIELDS = [
  "instructions",
  "memories",
  "user_facts",
  "skills",
  "routines",
  "apps",
  "workspace_files",
];
/**
 * The first property of an export document, after any whitespace following its `{`. Sticky,
 * so each brace reads only its own whitespace run and the scan stays linear.
 */
const EXPORT_START = /\s*(?:["'“‘]?[\p{L}_][\p{L}\p{N}_-]*["'“”‘’]?\s*:|\/\/|\/\*)/uy;

/** Tolerates JSON5 syntax in pasted replies. Uploaded normalized documents use strict JSON. */
function looseJson(source: string): unknown {
  try {
    return JSON5.parse(source) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Every top-level `{…}` in a reply, by brace matching that skips JSON strings, and whether an
 * export document was left unclosed.
 */
function bracedObjects(source: string): { found: string[]; cutOff: boolean } {
  const found: string[] = [];
  const starts: { index: number; export: boolean; foundAt: number }[] = [];
  let quote: string | null = null;
  let candidates = 0;
  let comment: "line" | "block" | null = null;
  // Quotes delimit strings only inside an export: a brace in chat text (`{Sam's bot}`) is prose.
  let openExports = 0;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (comment === "line") {
      if (char === "\n" || char === "\r") comment = null;
      continue;
    }
    if (comment === "block") {
      if (char === "*" && source[index + 1] === "/") {
        comment = null;
        index += 1;
      }
      continue;
    }
    if (!quote && openExports > 0 && char === "/") {
      if (source[index + 1] === "/") {
        comment = "line";
        index += 1;
        continue;
      }
      if (source[index + 1] === "*") {
        comment = "block";
        index += 1;
        continue;
      }
    }
    if (quote) {
      if (char === "\\") index += 1;
      else if (char === quote) quote = null;
    } else if (openExports > 0 && (char === '"' || char === "'")) quote = char;
    else if (char === "{") {
      EXPORT_START.lastIndex = index + 1;
      const candidate = EXPORT_START.test(source);
      if (candidate && openExports === 0 && ++candidates > 100)
        throw new GrokBotExportError("too_large");
      if (starts.length >= 128) throw new GrokBotExportError("too_large");
      if (candidate) openExports += 1;
      starts.push({ index, export: candidate, foundAt: found.length });
    } else if (char === "}") {
      const start = starts.pop();
      if (start?.export) {
        openExports -= 1;
        const part = source.slice(start.index, index + 1);
        if (isExportDocument(looseJson(part) ?? looseJson(repairQuotes(part))))
          found.splice(start.foundAt);
        found.push(part);
      }
    }
  }
  return {
    found,
    cutOff: starts.some(
      (start) =>
        start.export &&
        /^\{\s*["'“‘]?(?:format|version|bots)["'“”‘’]?\s*:/.test(
          source.slice(start.index, start.index + 80),
        ),
    ),
  };
}

const isExportDocument = (value: unknown): value is Json =>
  isRecord(value) &&
  (value.format === undefined || value.format === GROK_BOT_EXPORT_FORMAT) &&
  (Array.isArray(value.bots) ||
    (value.format === GROK_BOT_EXPORT_FORMAT && Array.isArray(value.groups)));
const looksLikeBot = (value: unknown): value is Json =>
  isRecord(value) && Boolean(text(value.name)) && BOT_FIELDS.some((key) => key in value);

/**
 * Inside a reply only export-shaped objects count, so an example routine list is not a Bot.
 * Text that is nothing but JSON may also be a bare Bot or a list of them. Curly quotes are
 * repaired only once the text as written found nothing.
 */
function repairQuotes(source: string): string {
  return source.replace(/[“”]/g, '"').replace(/(?<![\p{L}\p{N}])[‘’]|[‘’](?![\p{L}\p{N}])/gu, "'");
}

function documentsIn(source: string): Json[] {
  const repaired = repairQuotes(source);
  // Set by the last text tried: an export part that never closed would leave its setup out.
  let cutOff = false;
  for (const version of repaired === source ? [source] : [source, repaired]) {
    const whole = looseJson(version.trim());
    if (isExportDocument(whole)) return [whole];
    if (looksLikeBot(whole)) return [{ bots: [whole] }];
    if (Array.isArray(whole) && whole.length > 0 && whole.every(looksLikeBot)) {
      return [{ bots: whole }];
    }
    const scan = bracedObjects(version);
    cutOff = scan.cutOff;
    if (cutOff) continue;
    const documents = scan.found
      .map((part) => looseJson(part) ?? looseJson(repairQuotes(part)))
      .filter(isExportDocument);
    if (documents.length > 0) return documents;
  }
  if (cutOff) throw new GrokBotExportError("cut_off");
  return [];
}

function readApp(app: unknown): GrokBotApp[] {
  const record = isRecord(app) ? app : {};
  const name =
    typeof app === "string" ? app.trim() : first(record.name, record.label, record.id, record.slug);
  if (!name) return [];
  return [
    {
      name: oneLine(name),
      mcpUrl: first(record.mcp_url, record.mcpUrl),
      transport: first(record.transport, record.type).toLowerCase(),
      headerNames: isRecord(record.headers) ? Object.keys(record.headers) : [],
    },
  ];
}

function readWorkspaceFiles(bot: Json): GrokBotWorkspaceFile[] {
  const raw = [...list(bot.workspace_files), ...list(bot.workspaceFiles), ...list(bot.files)];
  const files: GrokBotWorkspaceFile[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const path = first(entry.path, entry.name);
    if (!path) continue;
    const archivePath = first(entry.archive_path, entry.archivePath) || undefined;
    const content = typeof entry.content === "string" ? entry.content : "";
    if (!archivePath && typeof entry.content !== "string") continue;
    files.push({ path, content, ...(archivePath ? { archivePath } : {}) });
  }
  return files;
}

function readGroup(group: Json): GrokBotGroup | null {
  const name = oneLine(first(group.name, group.title));
  if (!name) return null;
  const rawMembers = [
    ...list(group.members),
    ...list(group.member_ids),
    ...list(group.memberIds),
    ...list(group.member_export_ids),
    ...list(group.memberExportIds),
    ...list(group.bot_ids),
    ...list(group.botIds),
    ...list(group.bots),
  ];
  const members: string[] = [];
  const seen = new Set<string>();
  for (const entry of rawMembers) {
    const ref = isRecord(entry)
      ? first(entry.export_id, entry.exportId, entry.bot_id, entry.botId, entry.id, entry.name)
      : text(entry);
    const cleaned = oneLine(ref);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    members.push(cleaned);
  }
  return {
    exportId: first(group.export_id, group.exportId, group.id) || undefined,
    name: name.slice(0, GROUP_NAME_MAX_LENGTH),
    members,
  };
}

export function mergeGrokGroups(groups: readonly GrokBotGroup[]): GrokBotGroup[] {
  const merged = new Map<string | symbol, GrokBotGroup>();
  const seenExact = new Set<string>();
  for (const group of groups) {
    if (!group.exportId) {
      const exactKey = JSON.stringify([group.name.toLowerCase(), group.members]);
      if (seenExact.has(exactKey)) continue;
      seenExact.add(exactKey);
      merged.set(Symbol(), { ...group, members: [...group.members] });
      continue;
    }
    const key = `id:${group.exportId}`;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { ...group, members: [...group.members] });
      continue;
    }
    const seen = new Set(existing.members);
    const members = [...existing.members];
    for (const member of group.members) {
      if (!seen.has(member)) {
        seen.add(member);
        members.push(member);
      }
    }
    merged.set(key, {
      exportId: existing.exportId,
      name: existing.name || group.name,
      members,
    });
  }
  return [...merged.values()];
}

function readBot(bot: Json): GrokBot {
  const workspaceFiles = readWorkspaceFiles(bot);
  return {
    exportId: first(bot.export_id) || undefined,
    name: oneLine(first(bot.name)),
    title: oneLine(first(bot.title)),
    description: first(bot.description),
    instructions:
      [bot.instructions, bot.soul, bot.systemPrompt].find(
        (value): value is string => typeof value === "string" && Boolean(value.trim()),
      ) ?? "",
    memories: strings(bot.memories),
    userFacts: strings([...list(bot.user_facts), ...list(bot.userFacts)]),
    skills: list(bot.skills).flatMap((skill): GrokBotSkill[] => {
      if (typeof skill === "string") {
        return skill.trim() ? [{ name: oneLine(skill), description: "", instructions: "" }] : [];
      }
      if (!isRecord(skill)) return [];
      return [
        {
          name: oneLine(first(skill.name, skill.title)),
          description: first(skill.description, skill.summary),
          instructions:
            [skill.instructions, skill.body, skill.content, skill.text].find(
              (value): value is string => typeof value === "string" && Boolean(value.trim()),
            ) ?? "",
        },
      ];
    }),
    routines: list(bot.routines).flatMap((routine): GrokBotRoutine[] =>
      isRecord(routine)
        ? [
            {
              name: oneLine(first(routine.name, routine.title)),
              instruction: first(
                routine.instruction,
                routine.prompt,
                routine.instructions,
                routine.task,
              ),
              trigger: first(routine.trigger).toLowerCase(),
              cron: first(routine.schedule_cron, routine.cron, routine.cronExpression),
              when: first(routine.schedule_text, routine.schedule, routine.when),
              timeZone: first(routine.timezone, routine.timeZone, routine.tz),
              skills: strings(routine.skills),
              details: first(routine.trigger_details, routine.details),
            },
          ]
        : [],
    ),
    apps: [
      ...new Map(
        [...list(bot.apps), ...list(bot.plugins), ...list(bot.integrations)]
          .flatMap(readApp)
          .map((app) => [JSON.stringify(app), app]),
      ).values(),
    ],
    ...(workspaceFiles.length ? { workspaceFiles } : {}),
  };
}

/** Two parts of one text: the fuller part when one holds the other, else both in order. */
function joinParts(earlier: string, later: string): string {
  if (!later || earlier === later) return earlier;
  if (!earlier) return later;
  return `${earlier}\n\n${later}`;
}

/**
 * Split parts join only by explicit export identity: lists join, dropping exact repeats, instructions join their distinct
 * parts, and other fields keep the last non-empty value, so a split or repeated export brings
 * each thing once.
 */
function mergeBots(bots: readonly GrokBot[]): GrokBot[] {
  const union = <T>(mine: T[], theirs: T[]) => [
    ...new Map([...mine, ...theirs].map((item) => [JSON.stringify(item), item])).values(),
  ];
  // A later part naming a skill again continues it; skills within one part stay apart.
  const joinSkills = (mine: GrokBotSkill[], theirs: GrokBotSkill[]) => {
    const skills = [...mine];
    const positions = new Map<string, { indices: number[]; next: number }>();
    mine.forEach((skill, index) => {
      if (!skill.name) return;
      const name = skill.name.toLowerCase();
      const entry = positions.get(name) ?? { indices: [], next: 0 };
      entry.indices.push(index);
      positions.set(name, entry);
    });
    for (const skill of theirs) {
      const entry = skill.name ? positions.get(skill.name.toLowerCase()) : undefined;
      const at = entry ? (entry.indices[entry.next++] ?? -1) : -1;
      const earlier = skills[at];
      if (!earlier) {
        skills.push(skill);
        continue;
      }
      skills[at] = {
        name: earlier.name,
        description: earlier.description || skill.description,
        instructions: joinParts(earlier.instructions, skill.instructions),
      };
    }
    return skills;
  };
  const merged = new Map<string | symbol, GrokBot>();
  const instructionParts = new Map<string | symbol, Set<string>>();
  for (const bot of bots) {
    const key = bot.exportId ? JSON.stringify([bot.exportId, bot.name.toLowerCase()]) : Symbol();
    const into = merged.get(key);
    const parts = instructionParts.get(key) ?? new Set<string>();
    const repeated = parts.has(bot.instructions);
    parts.add(bot.instructions);
    instructionParts.set(key, parts);
    merged.set(
      key,
      into
        ? {
            exportId: into.exportId,
            name: into.name,
            title: bot.title || into.title,
            description: bot.description || into.description,
            instructions: repeated
              ? into.instructions
              : joinParts(into.instructions, bot.instructions),
            memories: union(into.memories, bot.memories),
            userFacts: union(into.userFacts, bot.userFacts),
            skills: joinSkills(into.skills, bot.skills),
            routines: union(into.routines, bot.routines),
            apps: union(into.apps, bot.apps),
            ...(into.workspaceFiles?.length || bot.workspaceFiles?.length
              ? {
                  workspaceFiles: union(into.workspaceFiles ?? [], bot.workspaceFiles ?? []),
                }
              : {}),
          }
        : bot,
    );
    const current = merged.get(key)!;
    // Skills, apps and routines each become a named item. Memories and facts about the user
    // become one document each: their size is checked once all parts are joined.
    if (
      [current.skills, current.apps, current.routines].some((items) => items.length > 100) ||
      [current.memories, current.userFacts].some((items) => items.length > MEMORY_ENTRY_LIMIT)
    )
      throw new GrokBotExportError("too_large");
  }
  return [...merged.values()];
}

/** Refuses newer formats, then joins split parts by explicit identity. */
function bundleIn(documents: readonly Json[], { requireBots = true } = {}): GrokBotExportBundle {
  if (documents.some((document) => Number(document.version) > 1)) {
    throw new GrokBotExportError("newer_version");
  }
  const raw = documents.flatMap((document) =>
    Array.isArray(document.bots)
      ? document.bots.filter(isRecord)
      : looksLikeBot(document)
        ? [document]
        : [],
  );
  const rawGroups = documents.flatMap((document) =>
    Array.isArray(document.groups) ? document.groups.filter(isRecord) : [],
  );
  if (
    raw.length > 100 ||
    rawGroups.length > 100 ||
    raw.some(
      (bot) =>
        [bot.skills, bot.apps, bot.plugins, bot.integrations, bot.routines].some(
          (items) => Array.isArray(items) && items.length > 100,
        ) ||
        [bot.memories, bot.user_facts, bot.userFacts].some(
          (items) => Array.isArray(items) && items.length > MEMORY_ENTRY_LIMIT,
        ),
    )
  )
    throw new GrokBotExportError("too_large");
  const parsed = raw.map(readBot).filter((bot) => bot.name);
  // Repeats are dropped here, so the chosen Bot's re-sent export carries each entry once.
  const bots = mergeBots(parsed).map((bot) => ({
    ...bot,
    memories: distinct(bot.memories),
    userFacts: distinct(bot.userFacts),
  }));
  const groups = mergeGrokGroups(
    rawGroups.flatMap((entry) => {
      const group = readGroup(entry);
      return group ? [group] : [];
    }),
  );
  if (requireBots && bots.length === 0) throw new GrokBotExportError("not_export");
  // Memories split across documents of an imported file's size; only one entry too long for a
  // document of its own cannot come over.
  if (
    bots.some((bot) =>
      [...bot.memories, ...bot.userFacts].some(
        (item) => bullets([item]).length > AGENT_IMPORT_MAX_FILE_LENGTH,
      ),
    )
  )
    throw new GrokBotExportError("too_large");
  return { bots, groups };
}

/**
 * The Bots and explicit groups in a reply or file: a bare document, a fenced one, or several
 * with chat text around them. Key-shaped text the reader keeps is flagged or screened later,
 * never silently imported.
 */
export function parseGrokBotBundle(
  source: string,
  options?: { requireBots?: boolean },
): GrokBotExportBundle {
  if (source.length > GROK_BOT_REPLY_MAX_LENGTH) throw new GrokBotExportError("too_large");
  const documents = documentsIn(source.replace(/^\uFEFF/, ""));
  if (documents.length === 0) {
    const cutOff = source.split("{").length > source.split("}").length;
    throw new GrokBotExportError(cutOff ? "cut_off" : "not_export");
  }
  return bundleIn(documents, options);
}

/**
 * The Bots in a reply or file: a bare document, a fenced one, or several with chat text
 * around them. Key-shaped text the reader keeps is flagged or screened later, never silently
 * imported.
 */
export function parseGrokBotExport(source: string): GrokBot[] {
  return parseGrokBotBundle(source).bots;
}

/** The one document `grokBotExportJson` writes, read strictly: no repairs, no searching. */
export function readGrokBotExportJson(source: string): GrokBot[] {
  let document: unknown;
  try {
    document = JSON.parse(source);
  } catch {
    throw new GrokBotExportError("not_export");
  }
  if (!isExportDocument(document)) throw new GrokBotExportError("not_export");
  return bundleIn([document]).bots;
}

/** One Bot as an export document; both readers read it back unchanged. */
export function grokBotExportJson(bot: GrokBot): string {
  // Never upload unsafe paths or credential-shaped inline workspace files to preview/create.
  const workspaceFiles = bot.workspaceFiles?.filter((file) => {
    if (file.archivePath) return false;
    const safe = isSafeWorkspaceImportPath(file.path);
    return Boolean(safe && !isCredentialWorkspacePath(safe) && !looksLikeCredential(file.content));
  });
  return JSON.stringify({
    format: GROK_BOT_EXPORT_FORMAT,
    version: 1,
    bots: [
      {
        export_id: bot.exportId,
        name: bot.name,
        title: bot.title,
        description: bot.description,
        instructions: bot.instructions,
        memories: bot.memories,
        user_facts: bot.userFacts,
        skills: bot.skills,
        routines: bot.routines.map((routine) => ({
          name: routine.name,
          instruction: routine.instruction,
          trigger: routine.trigger,
          schedule_cron: routine.cron,
          schedule_text: routine.when,
          timezone: routine.timeZone,
          skills: routine.skills,
          trigger_details: routine.details,
        })),
        apps: bot.apps.map((app) => ({
          name: app.name,
          mcp_url: app.mcpUrl,
          transport: app.transport,
          headers: Object.fromEntries(app.headerNames.map((name) => [name, ""])),
        })),
        ...(workspaceFiles?.length
          ? {
              workspace_files: workspaceFiles.map((file) => ({
                path: file.path,
                content: file.content,
              })),
            }
          : {}),
      },
    ],
  });
}

/** Joins split parts and drops duplicate memories/facts. Used by archive reading too. */
export function mergeGrokBots(bots: readonly GrokBot[]): GrokBot[] {
  return mergeBots(bots).map((bot) => ({
    ...bot,
    memories: distinct(bot.memories),
    userFacts: distinct(bot.userFacts),
  }));
}

const CLOCK_TRIGGERS = new Set(["", "schedule", "scheduled", "time", "cron", "interval"]);
/** Services that start a routine by calling a webhook. */
const WEBHOOK_TRIGGERS = new Set(["webhook", "linear", "sentry", "pagerduty"]);
const GIT_TRIGGERS = new Set(["github"]);
const EMAIL_TRIGGERS = new Set(["email"]);

/** How a routine can start here. Schedules, webhooks and Git events always can. */
export type GrokRoutineTrigger =
  | { kind: "schedule"; cron: string }
  | { kind: "webhook" }
  | { kind: "git" }
  | { kind: "message"; provider: string }
  | { kind: "email" };

/** The event triggers this server receives, as the routine editor offers them. */
export type RoutineTriggersAvailable = {
  /** Messaging providers this server runs. */
  messageProviders: readonly string[];
  /** Whether it receives email for bots. */
  email: boolean;
};

export const NO_OPTIONAL_ROUTINE_TRIGGERS: RoutineTriggersAvailable = {
  messageProviders: [],
  email: false,
};

/** The trigger a routine maps to here, or null when its schedule or event cannot be set up. */
export function grokRoutineTrigger(
  routine: GrokBotRoutine,
  available: RoutineTriggersAvailable,
): GrokRoutineTrigger | null {
  const { trigger } = routine;
  if (CLOCK_TRIGGERS.has(trigger)) {
    for (const candidate of [routine.cron, routine.when]) {
      if (!candidate) continue;
      try {
        if (nextCronDateAcrossStrict([candidate], new Date(), "UTC") !== null) {
          return { kind: "schedule", cron: candidate };
        }
      } catch {
        // Not a cron: the words, or nothing.
      }
    }
    return null;
  }
  if (WEBHOOK_TRIGGERS.has(trigger)) return { kind: "webhook" };
  if (GIT_TRIGGERS.has(trigger)) return { kind: "git" };
  if (EMAIL_TRIGGERS.has(trigger)) return available.email ? { kind: "email" } : null;
  const provider = messagingProviderNamed(trigger, available.messageProviders);
  return provider ? { kind: "message", provider } : null;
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

const FRONTMATTER = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

/** Each skill as it is saved, or the reason it is not, in export order. */
function grokSkills(bot: GrokBot) {
  const used = new Set<string>();
  return bot.skills.map((skill, index) => {
    const unsafeName = looksLikeCredential(skill.name);
    const path = `skills/${unsafeName ? index + 1 : skill.name || index + 1}`;
    if (unsafeName) return { source: skill, path, item: null };
    const body = skill.instructions.replace(FRONTMATTER, "").trimEnd();
    const parsed = FRONTMATTER.test(skill.instructions) ? parseSkillMd(skill.instructions) : null;
    const front = parsed && !("error" in parsed) ? parsed : null;
    if (!body && !front) return { source: skill, path, item: null };
    const fromFront = front?.description ?? "";
    const firstLine = body.split("\n").find((line) => line.trim()) ?? "";
    const description = oneLine(
      skill.description || fromFront || firstLine.replace(/^#+\s*/, ""),
    ).slice(0, 2000);
    const name = freeName(slug(skill.name) || `skill-${index + 1}`, used, "");
    let item: AgentImportSkill | null = null;
    try {
      // A complete SKILL.md keeps every byte but its name, so nested metadata (requirements,
      // platforms) still marks what it needs; the frontmatter parser would flatten it.
      const markdown = front
        ? renameSkillMd(skill.instructions, name)
        : `${buildSkillMd({ name, description, body })}\n`;
      item = skillItem(`skills:${name}`, markdown);
    } catch {
      item = null;
    }
    return { source: skill, path, item };
  });
}

/**
 * Lowercase name in the export → the name the skill is saved under. A saved name is also
 * accepted, but never over a skill the export itself calls by that name.
 */
export function grokSkillNames(bot: GrokBot): Map<string, string> {
  const saved = grokSkills(bot).flatMap(({ source, item }) => (item ? [{ source, item }] : []));
  const names = new Map(saved.map(({ source, item }) => [source.name.toLowerCase(), item.name]));
  for (const { item } of saved) {
    const alias = item.name.toLowerCase();
    if (!names.has(alias)) names.set(alias, item.name);
  }
  return names;
}

/** One bullet per entry; an entry's own lines stay, indented under it. */
function bullets(lines: readonly string[]): string {
  return `${lines.map((line) => `- ${line.replace(/\r?\n/g, "\n  ")}`).join("\n")}\n`;
}

/** Far more entries than a Bot keeps; it bounds the work done before documents are built. */
const MEMORY_ENTRY_LIMIT = AGENT_IMPORT_MAX_FILE_LENGTH / 4;

/**
 * Bullets in documents no longer than an imported file: `MEMORY.md`, then `MEMORY-2.md`, ...
 * Entries stay whole and in order.
 */
function memoryDocuments(stem: string, lines: readonly string[]): AgentImportMemory[] {
  const parts: string[][] = [];
  let size = 0;
  for (const line of lines) {
    const length = bullets([line]).length;
    const current = parts.at(-1);
    if (!current || size + length > AGENT_IMPORT_MAX_FILE_LENGTH) {
      parts.push([line]);
      size = length;
    } else {
      current.push(line);
      size += length;
    }
  }
  return parts.map((part, index) => {
    const path = index === 0 ? `${stem}.md` : `${stem}-${index + 1}.md`;
    return memoryItem(path, path, path, bullets(part));
  });
}

/** Entries once, ignoring case and spacing, in their first order. */
function distinct(lines: readonly string[]): string[] {
  const seen = new Set<string>();
  return lines.filter((line) => {
    const key = line.replace(/\s+/g, " ").trim().toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const LEFTOVER_TITLE_MAX_LENGTH = 80;

/** A routine with every setting the export gave, for the new bot to set up in its chat. */
function routineLeftover(
  routine: GrokBotRoutine,
  index: number,
  skillNames: ReadonlyMap<string, string>,
): AgentImportLeftover {
  // An imported skill is mentioned by the name it is saved under, as a created routine does, so
  // a rename on a clash follows it.
  const skills = routine.skills.map((name) => {
    const saved = skillNames.get(name.toLowerCase());
    return saved ? `@${saved}` : name;
  });
  const name = routine.name.replace(/\s+/g, " ").trim();
  const title = name.slice(0, LEFTOVER_TITLE_MAX_LENGTH) || "Routine";
  const fields = [
    // A name too long for the title is kept whole here.
    ["Name", name === title ? "" : name],
    ["Trigger", routine.trigger || "unknown"],
    ["Details", routine.details],
    ["Schedule", routine.when],
    ["Cron", routine.cron],
    ["Time zone", routine.timeZone],
    ["Skills", skills.join(", ")],
  ].flatMap(([label, value]) => (value ? [`- ${label}: ${value}`] : []));
  return {
    id: `leftover:routine:${index}`,
    // The title sits outside the fence, so it stays one short line.
    title,
    content: `${fields.join("\n")}\n\n${routine.instruction}\n`,
  };
}

/** A leftover is posted whole in one chat message; one that cannot fit is left out. */
function fitsChatMessage(item: AgentImportLeftover): boolean {
  if (item.content.length > THREAD_MESSAGE_TEXT_MAX_LENGTH) return false;
  const [only, ...more] = agentImportLeftoverMessages([item]);
  // Room is kept for skill names that grow when a clash renames them.
  return more.length === 0 && (only?.length ?? 0) <= THREAD_MESSAGE_TEXT_MAX_LENGTH - 2_000;
}

/** Routines for the new bot's chat to set up, and those too long for one of its messages. */
export function routineLeftovers(
  routines: readonly GrokBotRoutine[],
  skillNames: ReadonlyMap<string, string> = new Map(),
): Pick<AgentImportParse, "skipped"> & { leftovers: AgentImportLeftover[] } {
  const leftovers = routines.map((routine, index) => routineLeftover(routine, index, skillNames));
  return {
    leftovers: leftovers.filter(fitsChatMessage),
    skipped: leftovers
      .filter((item) => !fitsChatMessage(item))
      // A name shaped like a key is not shown.
      .map((item) => ({
        path: `routines: ${looksLikeCredential(item.title) ? "Routine" : item.title}`,
        reason: "unsupported" as const,
      })),
  };
}

/**
 * Imported text is data: nothing here follows it. Routines and apps are added by the server;
 * a routine none of `triggers` can start is left over for the new bot's chat.
 */
export function parseGrokBot(
  bot: GrokBot,
  triggers: RoutineTriggersAvailable = NO_OPTIONAL_ROUTINE_TRIGGERS,
): AgentImportParse {
  // Each field on its own: a fact in both stays in both documents.
  const memories = distinct(bot.memories);
  const userFacts = distinct(bot.userFacts);
  const toSetUp = bot.routines.filter(
    (routine) => routine.instruction && grokRoutineTrigger(routine, triggers) === null,
  );
  const leftovers = routineLeftovers(toSetUp, grokSkillNames(bot));
  const memory: AgentImportMemory[] = [
    ...memoryDocuments("MEMORY", memories),
    ...memoryDocuments("USER", userFacts),
  ];
  const skills = grokSkills(bot);
  const workspaceFiles: AgentImportWorkspaceFile[] = [];
  const workspaceSkipped: AgentImportParse["skipped"] = [];
  const seenWorkspacePaths = new Set<string>();
  for (const file of bot.workspaceFiles ?? []) {
    if (file.archivePath) continue;
    const safePath = isSafeWorkspaceImportPath(file.path);
    if (!safePath) {
      workspaceSkipped.push({
        path: isCredentialWorkspacePath(file.path)
          ? "workspace file"
          : `workspace: ${oneLine(file.path).slice(0, 80) || "file"}`,
        reason: isCredentialWorkspacePath(file.path) ? "contains_key" : "unsupported",
      });
      continue;
    }
    if (isCredentialWorkspacePath(safePath) || looksLikeCredential(file.content)) {
      workspaceSkipped.push({
        path: isCredentialWorkspacePath(safePath) ? "workspace file" : `workspace/${safePath}`,
        reason: "contains_key",
      });
      continue;
    }
    const size = utf8ByteLength(file.content);
    if (
      file.content.includes("\0") ||
      file.content.length > AGENT_IMPORT_MAX_FILE_LENGTH ||
      size > AGENT_IMPORT_MAX_WORKSPACE_FILE_BYTES ||
      workspaceFiles.length >= AGENT_IMPORT_MAX_WORKSPACE_FILES
    ) {
      workspaceSkipped.push({ path: `workspace/${safePath}`, reason: "unsupported" });
      continue;
    }
    const key = safePath.toLowerCase();
    if (seenWorkspacePaths.has(key)) continue;
    seenWorkspacePaths.add(key);
    workspaceFiles.push({
      id: `workspace:${safePath}`,
      path: safePath,
      title: safePath,
      content: file.content,
      size,
    });
  }
  const instructions = bot.instructions;
  return {
    suggestedName: bot.name.slice(0, BOT_NAME_MAX_LENGTH),
    suggestedDescription: (bot.description || bot.title).slice(0, BOT_DESCRIPTION_MAX_LENGTH),
    instructions: instructions
      ? [
          {
            id: "instructions:instructions",
            title: "Instructions",
            content: `${instructions}\n`,
            role: "working",
            stock: false,
            mentions: [],
          },
        ]
      : [],
    memory,
    leftovers: leftovers.leftovers,
    workspaceFiles,
    skills: skills.flatMap(({ item }) => (item ? [item] : [])),
    skipped: [
      ...skills.flatMap(({ item, path }) =>
        item ? [] : [{ path, reason: "invalid_skill" as const }],
      ),
      ...leftovers.skipped,
      ...workspaceSkipped,
    ],
  };
}
