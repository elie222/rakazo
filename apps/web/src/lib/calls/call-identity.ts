import { dictation as composerDictation } from "./dictation.js";
import { publishSignedInUser, watchOtherTabs } from "./signed-in-user.js";

type CallIdentityHost = {
  dropCall: () => void;
  clearEndedNotice: () => void;
  endCallQuietly: () => void;
  bumpSessionEpoch: () => void;
  closesSettled: () => Promise<void>;
};

/** The signed-in user this page belongs to; undefined until the session first resolves. */
let identity: string | null | undefined;
/** The page is being left for a new session: an answer arriving before it unloads starts nothing. */
let leaving = false;
/** Set once the session changed under this page; a pending sign-out then reloads instead. */
let sessionChangedHere = false;
let host: CallIdentityHost | null = null;

export function bindCallIdentity(next: CallIdentityHost): void {
  host = next;
}

export function getCallIdentity(): string | null | undefined {
  return identity;
}

export function sessionChangedUnderPage(): boolean {
  return sessionChangedHere;
}

/** The page is being left for a new session: nothing more may be sent for the old one. */
export function isLeavingSession(): boolean {
  return leaving;
}

/** The session is already gone: end the call without a hang-up the old user can no longer send. */
export function endCallSignedOut(): void {
  host?.bumpSessionEpoch();
  composerDictation.stop("cancel");
  host?.dropCall();
  host?.clearEndedNotice();
}

/**
 * The session changed under this page: end the call here, then load a fresh page so nothing
 * from the old session, such as a pending call start or a queued request, survives.
 */
function reloadForNewSession(): void {
  endCallSignedOut();
  // A sign-out still waiting to send must not send it with the new session's cookie.
  sessionChangedHere = true;
  // Already leaving, for example signing out: that page load is fresh too.
  if (leaving) return;
  leaving = true;
  window.location.reload();
}

/**
 * Hangs up while the session still exists, waiting at most `CALL_HANG_UP_WAIT_MS` for pending
 * sends and hang-ups. Hang-ups still queued after that are dropped: by the time they run, the
 * cookie they send may belong to no one or to another user. The page is left right after.
 */
export async function endCallBeforeSignOut(): Promise<void> {
  leaving = true;
  composerDictation.stop("cancel");
  host?.endCallQuietly();
  await host?.closesSettled();
  host?.bumpSessionEpoch();
}

/** A call belongs to the signed-in user: when that user changes or signs out, the page reloads. */
export function syncCallIdentity(userId: string | null): void {
  const previous = identity;
  if (previous === userId) return;
  identity = userId;
  publishSignedInUser(userId);
  if (typeof previous === "string") reloadForNewSession();
  else if (userId !== null) watchOtherTabs(() => identity, reloadForNewSession);
}

/** This page signed out and leaves on its own: other tabs reload, this one does not. */
export function forgetSignedInUser(): void {
  identity = null;
  publishSignedInUser(null);
}

/** Tests restore the page after a sign-out wait, which a real page would leave by reloading. */
export function resetCallIdentityForTests(): void {
  identity = undefined;
  leaving = false;
  sessionChangedHere = false;
}
