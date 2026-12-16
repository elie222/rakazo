import { BACKGROUND_HELPER_TASK_CUE } from "../tasks/background-helpers.prompt.js";

type RelayedOutcome = { name: string; status: string; text: string };

/** The outcomes a helper-result turn relays, from the blocks its prompt wraps them in. */
export function helperOutcomes(prompt: string): RelayedOutcome[] {
  if (prompt.startsWith(BACKGROUND_HELPER_TASK_CUE)) return [];
  return [
    ...prompt.matchAll(
      /<helper_result from="([^"]*)" status="(completed|failed|stopped)">\n([\s\S]*?)\n<\/helper_result>/g,
    ),
  ].map(([, name, status, text]) => ({ name: name!, status: status!, text: text! }));
}

/** The scripted reply to a helper-result turn: one result as it came, several each under its name. */
export function relayHelperOutcomes(outcomes: RelayedOutcome[]): string {
  const [only] = outcomes;
  if (only && outcomes.length === 1)
    return only.status === "failed"
      ? `your helper could not finish: ${only.text}`
      : `your helper finished: ${only.text}`;
  const lines = outcomes.map(({ name, status, text }) =>
    status === "completed" ? `- ${name}: ${text}` : `- ${name} ${status}: ${text}`,
  );
  return `your helpers finished:\n${lines.join("\n")}`;
}
