export function routineRunInstruction(
  name: string | undefined,
  alongsideChat: boolean,
  lastRun = false,
): string {
  const scheduled = `This is one scheduled run of your routine${name ? ` "${name}"` : ""}: do the work now, and do not schedule it again. For multi-item work, track what you verified. Skip stuck items, finish independent ones, then revisit gaps once if safe. Never treat unchecked items as clear. Include remaining gaps in your final report unless instructed to stay silent. If only the user can unblock you, ask for the specific action you need.`;
  const run = lastRun
    ? `${scheduled} It is the last run: the routine reaches its end date and is deleted after it, so say that it has ended when you report.`
    : scheduled;
  if (!alongsideChat) return run;
  return `${run} It runs alongside the chat, so you see only the chat's latest messages and this routine's earlier results; search the chat's history when you need more. When an earlier result already reported something, say what changed rather than repeating it.`;
}
