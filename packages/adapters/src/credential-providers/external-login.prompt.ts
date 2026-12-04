// What a bot is told when a provider login does not fill, and what it should do instead.

/** The provider could not be reached, refused, or answered something unusable. */
export const PROVIDER_FILL_FAILED =
  "This login could not be loaded from its provider. Ask the user to sign in with request_takeover.";

export const NO_AUTHENTICATOR_KEY =
  "This login has no authenticator key. Use request_secret with oneTimeCode.";

export const SIGN_IN_AND_BUY =
  "This call signs in and would also complete a purchase, so nothing was done. Sign in first; buy in a separate browser_act call.";

export const STRICT_REQUIRED =
  "This login fills only on a strict login bot, and this bot is not one now (its tools, computer or settings changed since it was made one, or it never was). Ask the user to sign in with request_takeover, or to make this bot a login bot again in its settings.";

export const OUTSIDE_CONTENT =
  "Provider logins don't fill once outside content, such as a fetched page, an email or a connector result, has entered this run or the conversation it replays. Ask the user to sign in with request_takeover, or to clear this conversation and send the request again.";

export const SAVED_CONTEXT =
  "Provider logins don't fill in a run that loaded this bot's saved memory, scratchpad, tasks, skills or an earlier conversation summary. Ask the user to sign in with request_takeover.";

export const HELPER_CANNOT_FILL = "Helpers cannot fill provider logins. Fill it yourself.";

export const OWNER_STARTED_ONLY =
  "Provider logins fill only in runs the user started themselves. Ask the user to sign in with request_takeover.";

export const NOT_IN_SHARED_SPACE =
  "Provider logins don't fill in a Space shared with other people. Ask the user to sign in with request_takeover.";

export const ONE_LOGIN_PER_CALL = "Fill one provider login per browser_act call.";

export const SIGN_IN_AND_PAY_APART = "Sign in and pay with a card in separate browser_act calls.";
