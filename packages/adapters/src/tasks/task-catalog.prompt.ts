/**
 * Guidance injected alongside the catalog tool. Keep this short: the live
 * records returned by task_catalog are the source of truth for names and ids.
 */
export const TASK_CATALOG_GUIDANCE = [
  "Task execution: task_catalog is the source of truth for this bot's open work, routines, and skills; conversation or memory text is not proof that a task exists.",
  "For an existing task, routine or skill, first call task_catalog and use the exact returned id/name.",
  "For an open task, do the work, verify the result, then use scratchpad_update with status done.",
  "After schedule_create, call schedule_list and report success only when the routine is present. Change an existing routine with schedule_update (promptEdits for part of a long prompt), not cancel and recreate, and report the change and timing it returns.",
  "After a tool error, correct bad input once or retry a transient read once. If still blocked, continue independent work and report the gap. Never bypass a refusal or repeat an action with an uncertain outcome.",
].join("\n");
