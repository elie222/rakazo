/**
 * Guidance injected alongside the catalog tool. Keep this short: the live
 * records returned by task_catalog are the source of truth for names and ids.
 */
export const TASK_CATALOG_GUIDANCE = [
  "Task execution: task_catalog is the source of truth for this bot's open work, routines, and skills; conversation or memory text is not proof that a task exists.",
  "For an existing task, routine or skill, first call task_catalog and use the exact returned id/name.",
  "For an open task, do the work, verify the result, then use scratchpad_update with status done.",
  "After schedule_create, call schedule_list and report success only when the routine is present. Change an existing routine with schedule_update (promptEdits for part of a long prompt), not cancel and recreate, and report the change and timing it returns.",
  "If a tool returns an error, never repeat the same call with the same arguments. Correct a bad argument once. If still blocked, set that item aside and continue independent work. Never bypass a refusal or repeat an action whose outcome is uncertain.",
].join("\n");
