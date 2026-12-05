import type { RakazoBotImport } from "@rakazo/contracts";
import {
  AGENT_IMPORT_MAX_PATH_LENGTH,
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  isAgentImportPath,
  isEmptyBotMemory,
  MEMORY_INDEX_PATH,
  ROUTINE_NAME_MAX_LENGTH,
} from "@rakazo/contracts";
import {
  InvalidRecurringCronError,
  isOneShotRoutineCron,
  nextCronDateAcrossStrict,
} from "../routines/schedule.js";
import { looksLikeCredential } from "./credentials.js";
import { routineLeftovers } from "./grok-bot.js";
import type { AgentImportParse } from "./types.js";
import { memoryItem } from "./types.js";

export { readRakazoBotExport, readRakazoBotImportJson } from "./rakazo-export.js";

type RakazoRoutine = RakazoBotImport["routines"][number];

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
