import {
  ACCOUNT_EXPORT_PAGE_PATH,
  ACCOUNT_IMPORT_PAGE_PATH,
  API_KEYS_PAGE_PATH,
  BOT_MCP_CONSENT_PATH,
  COMPUTER_SIGN_IN_CALLBACK_PATH,
} from "@rakazo/contracts";
import { isBotChatRouteId } from "@rakazo/core";

export const MCP_OAUTH_CALLBACK_PATH = "/mcp/oauth/callback";
export const SLACK_INSTALL_CALLBACK_PATH = "/messaging/slack/callback";

// The shared Pages list or a single Page review.
const PAGE_REVIEW_PATH = /^\/review(?:\/[A-Za-z0-9_-]{1,200})?\/?$/;

// A page open on its own, as a browser installs it, in the Space it belongs to.
/** A Space id as a page app's address carries it. */
export const PAGE_APP_SPACE_ID = /^[A-Za-z0-9_-]{1,200}$/;
const PAGE_APP_PATH = /^\/page\/[A-Za-z0-9_-]{1,200}(?:\/print)?(?:\?space=[A-Za-z0-9_-]{1,200})?$/;

/**
 * Where a team-chat conversation's waiting requests are answered, with the Space it is in and the
 * connected app's card a reply's link names.
 */
export const CONVERSATION_ASKS_PREFIX = "/app/c/";
const CONVERSATION_ASKS_PATH =
  /^\/app\/c\/[A-Za-z0-9_-]{1,200}(?:\?space=[A-Za-z0-9_-]{1,200}(?:&card=[A-Za-z0-9_-]{1,200})?)?$/;

// A Space invite link, an organization invitation's Join page, or a credit code to redeem.
const INVITE_PATH =
  /^\/(?:(?:invite|join)\/[A-Za-z0-9_-]{1,200}|redeem(?:\/[A-Za-z0-9_-]{1,64})?\/?)$/;

const BOT_CHAT_PREFIX = "/app/";

function isPlansDestination(next: string) {
  return next.startsWith("/app?") && new URLSearchParams(next.slice("/app?".length)).has("plans");
}

function isMcpConsentDestination(next: string) {
  return next.startsWith(`${BOT_MCP_CONSENT_PATH}?`);
}

/** The page sign-in or sign-up may return to; anything else is ignored, so `next` can't redirect off the app. */
export function signInNext(next: string | null): string | null {
  if (!next) return null;
  // A connector sign-in started on another device lands here signed out; finish it after sign-in.
  if (
    next === "/integrations/setup" ||
    next === ACCOUNT_EXPORT_PAGE_PATH ||
    next === ACCOUNT_IMPORT_PAGE_PATH ||
    next === API_KEYS_PAGE_PATH ||
    next === "/admin" ||
    next === "/admin/plugins" ||
    next === "/admin/templates" ||
    next === "/admin/access" ||
    next === "/admin/defaults" ||
    // The model-connection email opens the connect step.
    next === "/onboarding/model" ||
    // The agent-import email opens the import.
    next === "/app?import" ||
    isPlansDestination(next) ||
    isMcpConsentDestination(next) ||
    next.startsWith(`${MCP_OAUTH_CALLBACK_PATH}?`) ||
    next.startsWith(`${SLACK_INSTALL_CALLBACK_PATH}?`) ||
    next.startsWith(`${COMPUTER_SIGN_IN_CALLBACK_PATH}?`) ||
    INVITE_PATH.test(next) ||
    (next.startsWith(BOT_CHAT_PREFIX) && isBotChatRouteId(next.slice(BOT_CHAT_PREFIX.length))) ||
    PAGE_REVIEW_PATH.test(next) ||
    PAGE_APP_PATH.test(next) ||
    CONVERSATION_ASKS_PATH.test(next)
  ) {
    return next;
  }
  return null;
}

/** Where a new account starts, carrying a selected plan into onboarding. */
export function newAccountDestination(next: string | null): string {
  if (next && (INVITE_PATH.test(next) || isMcpConsentDestination(next))) return next;
  return next && isPlansDestination(next)
    ? `/onboarding${next.slice("/app".length)}`
    : "/onboarding";
}
