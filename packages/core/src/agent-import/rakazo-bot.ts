import type { RakazoBotImport } from "@rakazo/contracts";
import {
  AGENT_IMPORT_MAX_FILES,
  AGENT_IMPORT_MAX_PATH_LENGTH,
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  isAgentImportPath,
  isEmptyBotMemory,
  MEMORY_INDEX_PATH,
  RakazoBotImportSchema,
  ROUTINE_NAME_MAX_LENGTH,
} from "@rakazo/contracts";
import { abortableDelay } from "../primitives/async.js";
import { isRecord } from "../primitives/records.js";
import { textHash } from "../primitives/text-hash.js";
import {
  InvalidRecurringCronError,
  isOneShotRoutineCron,
  nextCronDateAcrossStrict,
} from "../routines/schedule.js";
import {
  AGENT_IMPORT_ARCHIVE_LIMITS,
  AgentImportArchiveError,
  openExportArchive,
} from "./archive.js";
import { looksLikeCredential } from "./credentials.js";
import { GrokBotExportError, routineLeftovers } from "./grok-bot.js";
import type { AgentImportParse } from "./types.js";
import { memoryItem } from "./types.js";

type RakazoRoutine = RakazoBotImport["routines"][number];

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
export function readRakazoBotExport(source: string): RakazoBotImport {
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
  const parsed = RakazoBotImportSchema.safeParse({ ...document, leftOut });
  if (!parsed.success) throw new GrokBotExportError("not_export");
  return parsed.data;
}

/** Keeps each synchronous JSON parse bounded, including the workspace and history it drops. */
export const RAKAZO_BOT_EXPORT_MAX_BYTES = 16 * 1024 * 1024;
/** The most bots one .zip of exports is made of: more than an import takes at once. */
export const RAKAZO_BOTS_EXPORT_MAX = 1000;

/** Stays clear of every system's file name limit, with room for a number and the ending. */
const EXPORT_NAME_MAX_BYTES = 100;
/** Names Windows keeps for devices, whatever follows the first dot. */
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

/**
 * The file name each bot's export gets in a .zip of them, in order: one any system can save,
 * never a folder, hidden file or device, and none repeated however it is written or cased.
 */
export function rakazoBotExportPaths(names: readonly string[]): string[] {
  const encoder = new TextEncoder();
  const taken = new Set<string>();
  return names.map((name) => {
    const cleaned = name
      .normalize("NFC")
      .toLowerCase()
      .replace(/[\\/:*?"<>|\p{Cc}\s]+/gu, "-")
      .replace(/^[.-]+/, "");
    let end = 0;
    let bytes = 0;
    for (const character of cleaned) {
      bytes += encoder.encode(character).length;
      if (bytes > EXPORT_NAME_MAX_BYTES) break;
      end += character.length;
    }
    while (cleaned[end - 1] === "." || cleaned[end - 1] === "-") end -= 1;
    const [head = "", ...rest] = (cleaned.slice(0, end) || "bot").split(".");
    const stem = [WINDOWS_DEVICE_NAME.test(head) ? `${head}-bot` : head, ...rest].join(".");
    let path = `${stem}-export.json`;
    for (let copy = 2; taken.has(path); copy += 1) path = `${stem}-${copy}-export.json`;
    taken.add(path);
    return path;
  });
}

/**
 * Takes `bytes` out of what the files chosen together may still decode, or refuses them all
 * as too large; checked before anything is read.
 */
export function spendRakazoReadBudget(budget: { bytes: number }, bytes: number): void {
  if (bytes > budget.bytes) throw new AgentImportArchiveError("too_large");
  budget.bytes -= bytes;
}

/** Only a file saved under this name is known as an export before it has been read. */
function isSavedExportName(path: string): boolean {
  return path.toLowerCase().endsWith("-export.json");
}

export type RakazoBotArchiveEntry = { path: string } & (
  | { hash: number; exported: RakazoBotImport }
  | { error: GrokBotExportError | AgentImportArchiveError }
);

/**
 * The bot exports in a .zip of them, each read as its own file would be. Other JSON inside is
 * skipped, unless it is named as an export is saved, when a file that cannot be read gets a row
 * saying why; a .zip with no export is not one. What its JSON holds comes out of `budget`, shared
 * by every file chosen with it. Only each export's hash is kept of its text, and the page gets a
 * turn between files.
 */
export async function readRakazoBotArchive(
  data: Uint8Array,
  budget: { bytes: number },
): Promise<RakazoBotArchiveEntry[]> {
  const archive = openExportArchive(data, {
    ...AGENT_IMPORT_ARCHIVE_LIMITS,
    fileBytes: RAKAZO_BOT_EXPORT_MAX_BYTES,
    readBytes: budget.bytes,
  });
  // An export holds at most this many bots, so a .zip with more saved exports is refused before
  // any is read. Other JSON is not counted: the read budget below bounds what it can cost.
  if (archive.paths.filter(isSavedExportName).length > RAKAZO_BOTS_EXPORT_MAX) {
    throw new AgentImportArchiveError("too_large");
  }
  // Checked up front, so a failure while reading one file is that file's own.
  // A file refused as too large is never read, so it takes none of the budget.
  const sizes = archive.paths
    .map((path) => archive.size(path) ?? 0)
    .filter((size) => size <= RAKAZO_BOT_EXPORT_MAX_BYTES);
  spendRakazoReadBudget(
    budget,
    sizes.reduce((sum, size) => sum + size, 0),
  );
  const entries: RakazoBotArchiveEntry[] = [];
  for (const path of archive.paths) {
    await abortableDelay(0);
    let text: string;
    try {
      if ((archive.size(path) ?? 0) > RAKAZO_BOT_EXPORT_MAX_BYTES) {
        throw new GrokBotExportError("too_large");
      }
      text = archive.read(path);
    } catch (error) {
      if (!(error instanceof GrokBotExportError || error instanceof AgentImportArchiveError)) {
        throw error;
      }
      // Unread, a file is known as an export only by the name an export is saved under.
      if (isSavedExportName(path)) entries.push({ path, error });
      continue;
    }
    try {
      entries.push({ path, hash: textHash(text), exported: readRakazoBotExport(text) });
    } catch (error) {
      if (!(error instanceof GrokBotExportError)) throw error;
      // Other JSON is not an export, but one saved as an export that cannot be read is damaged.
      if (error.code !== "not_export" || isSavedExportName(path)) entries.push({ path, error });
    }
  }
  if (entries.length === 0) throw new GrokBotExportError("not_export");
  return entries;
}

export function readRakazoBotImportJson(source: string): RakazoBotImport | null {
  const parsed = RakazoBotImportSchema.safeParse(parseExportJson(source));
  return parsed.success ? parsed.data : null;
}

/** A routine's name as shown and saved; one shaped like a key is never echoed. */
export function rakazoRoutineName(routine: RakazoRoutine, index: number): string {
  const name = routine.name.trim();
  if (!name || looksLikeCredential(name)) return `Routine ${index + 1}`;
  return name.slice(0, ROUTINE_NAME_MAX_LENGTH);
}

/** Passes the checks a routine save runs, so it can be created paused on these schedules. */
export function rakazoRoutineSchedulable(routine: RakazoRoutine): boolean {
  const { crons } = routine;
  if (!crons.length || crons.some(isOneShotRoutineCron)) return false;
  try {
    return nextCronDateAcrossStrict(crons, new Date(), "UTC") !== null;
  } catch (error) {
    if (error instanceof InvalidRecurringCronError) return false;
    throw error;
  }
}

/**
 * Imported text is data: nothing here follows it. Routines are added by the server; one
 * whose schedule cannot be created as it is goes to the new bot's chat to set up.
 */
export function parseRakazoBot(exported: RakazoBotImport): AgentImportParse {
  const { bot } = exported;
  const skipped: AgentImportParse["skipped"] = [];
  const memory: AgentImportParse["memory"] = [];
  const paths = new Set<string>();
  for (const document of exported.memory) {
    const { path, content } = document;
    if (path === MEMORY_INDEX_PATH && content.trim() && isEmptyBotMemory(document)) continue;
    // The bot's own documents are whole, at any size its export holds; a repeated path is reported.
    if (
      paths.has(path) ||
      path.length > AGENT_IMPORT_MAX_PATH_LENGTH ||
      !path.toLowerCase().endsWith(".md") ||
      !isAgentImportPath(path)
    ) {
      skipped.push({ path, reason: "invalid_file" });
      continue;
    }
    paths.add(path);
    memory.push(memoryItem(path, path, path, content));
  }
  for (const [index, routine] of exported.routines.entries()) {
    // A save refuses a routine with nothing to do.
    if (!routine.prompt.trim()) {
      skipped.push({
        path: `routines: ${rakazoRoutineName(routine, index)}`,
        reason: "unsupported",
      });
    }
  }
  const toSetUp = exported.routines
    .map((routine, index) => ({ ...routine, name: rakazoRoutineName(routine, index) }))
    .filter((routine) => routine.prompt.trim() && !rakazoRoutineSchedulable(routine))
    .map((routine) => ({
      name: routine.name,
      instruction: routine.prompt,
      trigger: routine.crons.length ? "schedule" : "",
      cron: routine.crons.join(", "),
      when: "",
      timeZone: routine.timezone,
      skills: [],
      details: "",
    }));
  const leftovers = routineLeftovers(toSetUp);
  return {
    suggestedName: bot.name.slice(0, BOT_NAME_MAX_LENGTH),
    suggestedDescription: bot.description.slice(0, BOT_DESCRIPTION_MAX_LENGTH),
    // Verbatim: a bot's own instructions are one text, headings and all.
    instructions: bot.instructions.trim()
      ? [
          {
            id: "instructions:instructions",
            title: "Instructions",
            content: bot.instructions,
            role: "working",
            stock: false,
            mentions: [],
          },
        ]
      : [],
    memory,
    skills: [],
    leftovers: leftovers.leftovers,
    skipped: [
      ...skipped,
      ...leftovers.skipped,
      ...exported.leftOut.map((path) => ({ path, reason: "not_copied" as const })),
    ],
  };
}
