import type { AutobotsBotImport } from "@autobots/contracts";
import {
  AGENT_IMPORT_MAX_PATH_LENGTH,
  AUTOBOTS_EXPORT_MAX_BYTES,
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  isAgentImportPath,
  isEmptyBotMemory,
  MEMORY_INDEX_PATH,
  ROUTINE_NAME_MAX_LENGTH,
} from "@autobots/contracts";
import { abortableDelay } from "../primitives/async.js";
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
import { readAutobotsBotExport } from "./autobots-export.js";
import { GrokBotExportError } from "./bot-export-error.js";
import { looksLikeCredential } from "./credentials.js";
import { routineLeftovers } from "./grok-bot.js";
import type { AgentImportParse } from "./types.js";
import { memoryItem } from "./types.js";

export { readAutobotsBotExport, readAutobotsBotImportJson } from "./autobots-export.js";

type AutobotsRoutine = AutobotsBotImport["routines"][number];

/** The most bots one .zip of exports is made of: more than an import takes at once. */
export const AUTOBOTS_BOTS_EXPORT_MAX = 1000;

/** Stays clear of every system's file name limit, with room for a number and the ending. */
const EXPORT_NAME_MAX_BYTES = 100;
/** Names Windows keeps for devices, whatever follows the first dot. */
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
const SAVED_EXPORT_SUFFIX = "-export.json";

/**
 * The file name each bot's export gets in a .zip of them, in order: one any system can save,
 * never a folder, hidden file or device, and none repeated however it is written or cased.
 */
export function autobotsBotExportPaths(names: readonly string[]): string[] {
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
    let path = `${stem}${SAVED_EXPORT_SUFFIX}`;
    for (let copy = 2; taken.has(path); copy += 1) path = `${stem}-${copy}${SAVED_EXPORT_SUFFIX}`;
    taken.add(path);
    return path;
  });
}

/**
 * Takes `bytes` out of what the files chosen together may still decode, or refuses them all
 * as too large; checked before anything is read.
 */
export function spendAutobotsReadBudget(budget: { bytes: number }, bytes: number): void {
  if (bytes > budget.bytes) throw new AgentImportArchiveError("too_large");
  budget.bytes -= bytes;
}

/** Only a file saved under this name is known as an export before it has been read. */
function isSavedExportName(path: string): boolean {
  return path.toLowerCase().endsWith(SAVED_EXPORT_SUFFIX);
}

export type AutobotsBotArchiveEntry = { path: string } & (
  | { hash: number; exported: AutobotsBotImport }
  | { error: GrokBotExportError | AgentImportArchiveError }
);

/**
 * The bot exports in a .zip of them, each read as its own file would be. Other JSON inside is
 * skipped, unless it is named as an export is saved, when a file that cannot be read gets a row
 * saying why; a .zip with no export is not one. What its JSON holds comes out of `budget`, shared
 * by every file chosen with it. Only each export's hash is kept of its text, and the page gets a
 * turn while files are read.
 */
export async function readAutobotsBotArchive(
  data: Uint8Array,
  budget: { bytes: number },
): Promise<AutobotsBotArchiveEntry[]> {
  const archive = openExportArchive(data, {
    ...AGENT_IMPORT_ARCHIVE_LIMITS,
    fileBytes: AUTOBOTS_EXPORT_MAX_BYTES,
    readBytes: budget.bytes,
  });
  // An export holds at most this many bots, so a .zip with more saved exports is refused before
  // any is read. Other JSON is not counted: the read budget below bounds what it can cost.
  if (archive.paths.filter(isSavedExportName).length > AUTOBOTS_BOTS_EXPORT_MAX) {
    throw new AgentImportArchiveError("too_large");
  }
  // Checked up front, so a failure while reading one file is that file's own.
  // A file refused as too large is never read, so it takes none of the budget.
  const sizes = archive.paths
    .map((path) => archive.size(path) ?? 0)
    .filter((size) => size <= AUTOBOTS_EXPORT_MAX_BYTES);
  spendAutobotsReadBudget(
    budget,
    sizes.reduce((sum, size) => sum + size, 0),
  );
  const entries: AutobotsBotArchiveEntry[] = [];
  let turn = Date.now();
  for (const path of archive.paths) {
    // A turn per file would take minutes for many small files, as timers are clamped.
    if (Date.now() - turn > 50) {
      await abortableDelay(0);
      turn = Date.now();
    }
    let text: string;
    try {
      if ((archive.size(path) ?? 0) > AUTOBOTS_EXPORT_MAX_BYTES) {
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
      entries.push({ path, hash: textHash(text), exported: readAutobotsBotExport(text) });
    } catch (error) {
      if (!(error instanceof GrokBotExportError)) throw error;
      // Other JSON is not an export, but one saved as an export that cannot be read is damaged.
      if (error.code !== "not_export" || isSavedExportName(path)) entries.push({ path, error });
    }
  }
  if (entries.length === 0) throw new GrokBotExportError("not_export");
  return entries;
}

/** A routine's name as shown and saved; one shaped like a key is never echoed. */
export function autobotsRoutineName(routine: AutobotsRoutine, index: number): string {
  const name = routine.name.trim();
  if (!name || looksLikeCredential(name)) return `Routine ${index + 1}`;
  return name.slice(0, ROUTINE_NAME_MAX_LENGTH);
}

/** Passes the checks a routine save runs, so it can be created paused on these schedules. */
export function autobotsRoutineSchedulable(routine: AutobotsRoutine): boolean {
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
export function parseAutobotsBot(exported: AutobotsBotImport): AgentImportParse {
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
        path: `routines: ${autobotsRoutineName(routine, index)}`,
        reason: "unsupported",
      });
    }
  }
  const toSetUp = exported.routines
    .map((routine, index) => ({ ...routine, name: autobotsRoutineName(routine, index) }))
    .filter((routine) => routine.prompt.trim() && !autobotsRoutineSchedulable(routine))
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
