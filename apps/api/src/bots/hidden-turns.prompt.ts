type BotIntroSignupSurvey = {
  use?: string | null;
  teamSize?: string | null;
  reason?: string | null;
};

const SIGNUP_REASON_PROMPT_MAX = 300;

function formatSignupSurveyContext(survey: BotIntroSignupSurvey | null | undefined): string[] {
  if (!survey) return [];
  const lines: string[] = [];
  const team = survey.teamSize?.trim();
  const teamSuffix = team ? ` (team of ${team})` : "";
  if (survey.use === "personal") lines.push("They signed up for personal use.");
  else if (survey.use === "work") lines.push(`They signed up for work${teamSuffix}.`);
  else if (survey.use === "both")
    lines.push(`They signed up for personal and work use${teamSuffix}.`);
  const reason = survey.reason?.trim().slice(0, SIGNUP_REASON_PROMPT_MAX);
  if (reason) lines.push(`They said they signed up to: ${JSON.stringify(reason)}.`);
  return lines;
}

/** The creation intro's hidden prompt. It names only the tools this bot still has. */
export function botIntroPrompt(input: {
  userName: string;
  spaceName: string | null;
  disabledBuiltinTools: readonly string[];
  signupSurvey?: BotIntroSignupSurvey | null;
  simple?: boolean;
}): string {
  const canAsk = !input.disabledBuiltinTools.includes("ask_user");
  const canUpdate = !input.disabledBuiltinTools.includes("update_bot");
  const byName = input.userName ? " by first name" : "";
  const survey = input.simple ? null : input.signupSurvey;
  const surveyLines = formatSignupSurveyContext(survey);
  const hasReason = Boolean(survey?.reason?.trim());
  const question = input.simple
    ? "what they want you for"
    : "what they want you for (or, if your profile already makes that clear, what to tackle first)";
  const options = input.simple
    ? "two to four short options that fit your name, anything your description or instructions already say, and what you know about them, never a stock list"
    : "two to four short, concrete task options grounded in what you know about them and anything your profile already says — avoid vague slogans or stock lists";
  return [
    [
      "You were just created.",
      input.userName ? `${input.userName} made you.` : undefined,
      input.spaceName ? `Their team space is called "${input.spaceName}".` : undefined,
      ...surveyLines,
    ]
      .filter(Boolean)
      .join(" "),
    // The greeting goes in the question itself, so the card stands on its own.
    canAsk
      ? `Call ask_user right away, with no text before it. Its question greets them${byName} in a few words and asks ${question}, with ${options}. They can also type their own answer.`
      : `Greet them${byName} in a few words and ask in one sentence ${question}, suggesting ${options}.`,
    hasReason
      ? "Build directly on what they said they signed up for instead of asking from scratch."
      : undefined,
    canUpdate
      ? 'Once you know what you are for, use update_bot to set what is already clear: a one-line description of what you do, your instructions on how you do it, and a short name if yours is still a placeholder like "New Bot". Leave anything vague unset to fill in later as the work becomes clearer, and otherwise keep your name and look.'
      : undefined,
    "Wait for their reply before starting work — then get started, asking one follow-up only if you cannot start without it.",
  ]
    .filter(Boolean)
    .join("\n");
}

/** The card is closed by a marker; the run that follows finishes whatever the call left open. */
export const HANG_UP_PROMPT =
  "The voice call just ended because the user hung up. First call end_call with a short title for the call (leave farewell empty). Then, if anything the user asked for during the call is still unfinished, complete it now as a normal chat reply with full formatting. If nothing is pending, reply with one short sentence.";

export function mcpConnectedPrompt(name: string): string {
  return `The user just connected the MCP server ${JSON.stringify(name)} from its approval card, so its tools are available now. Carry on with what they asked for. If nothing is left to do, confirm in one short sentence.`;
}

export function appConnectedPrompt(name: string, toolPrefix?: string): string {
  const source = toolPrefix ? ` Use tools prefixed with ${JSON.stringify(toolPrefix)}.` : "";
  return `The user just connected ${JSON.stringify(name)} from the chat card.${source} Continue any unfinished work that was waiting for this app. If none remains, briefly confirm the connection.`;
}
