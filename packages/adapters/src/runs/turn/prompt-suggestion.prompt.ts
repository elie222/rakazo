/**
 * Model-facing instruction appended to a completed turn's cached context to predict the human
 * user's next message. Uses NO_RESPONSE so callers can check `isExactNoResponse` across languages
 * without English phrase matching.
 */
export const PROMPT_SUGGESTION_INSTRUCTION =
  "Predict the human user's most likely next message in their own words and language, under 20 words. If there is no clear follow-up, reply with exactly NO_RESPONSE. Output only the message or NO_RESPONSE. Do not use tools.";
