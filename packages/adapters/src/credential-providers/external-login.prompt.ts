// What a bot is told when a provider login does not fill, and what it should do instead.

/** The provider could not be reached, refused, or answered something unusable. */
export const PROVIDER_FILL_FAILED =
  "This login could not be loaded from its provider. Ask the user to sign in with request_takeover.";

/** The password manager didn't take a bot's new login, so it was not saved anywhere. */
export const PROVIDER_SAVE_FAILED =
  "The user's password manager didn't save this login, so nothing was saved. Don't create the account with it. Try again later, or tell the user.";

export const NO_AUTHENTICATOR_KEY =
  "This login has no authenticator key. Use request_secret with oneTimeCode.";

export const SIGN_IN_AND_BUY =
  "This call signs in and would also complete a purchase, so nothing was done. Sign in first; buy in a separate browser_act call.";

export const HELPER_CANNOT_FILL = "Helpers cannot fill provider logins. Fill it yourself.";

export const ONE_LOGIN_PER_CALL = "Fill one provider login per browser_act call.";

export const SIGN_IN_AND_PAY_APART = "Sign in and pay with a card in separate browser_act calls.";
