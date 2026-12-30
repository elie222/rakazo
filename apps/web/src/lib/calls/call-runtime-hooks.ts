/**
 * Lightweight bridge so entry modules (app shell, auth, updates) do not statically pull in
 * `call-session`, `call-activity`, or `CallCard` before any voice feature is used.
 */
interface CallRuntimeHooks {
  voiceWorkInProgress?: () => boolean;
  syncCallIdentity?: (userId: string | null) => void;
  endCallBeforeSignOut?: () => Promise<void>;
  forgetSignedInUser?: () => void;
  sessionChangedUnderPage?: () => boolean;
}

const SIGNED_IN_USER_KEY = "rakazo.signedInUser";
const hooks: CallRuntimeHooks = {};
let activeCall = false;
const activeCallListeners = new Set<() => void>();
let hasIdentity = false;
let lastIdentity: string | null = null;

export function registerCallRuntimeHooks(next: CallRuntimeHooks): void {
  Object.assign(hooks, next);
  if (next.syncCallIdentity && hasIdentity) next.syncCallIdentity(lastIdentity);
}

export function setActiveCall(active: boolean): void {
  if (activeCall === active) return;
  activeCall = active;
  for (const listener of [...activeCallListeners]) listener();
}

export function hasActiveCall(): boolean {
  return activeCall;
}

export function subscribeActiveCall(listener: () => void): () => void {
  activeCallListeners.add(listener);
  return () => activeCallListeners.delete(listener);
}

export function voiceWorkInProgress(): boolean {
  return hooks.voiceWorkInProgress ? hooks.voiceWorkInProgress() : activeCall;
}

export function syncCallIdentity(userId: string | null): void {
  hasIdentity = true;
  lastIdentity = userId;
  hooks.syncCallIdentity?.(userId);
}

export function endCallBeforeSignOut(): Promise<void> {
  return hooks.endCallBeforeSignOut ? hooks.endCallBeforeSignOut() : Promise.resolve();
}

export function forgetSignedInUser(): void {
  if (hooks.forgetSignedInUser) {
    hooks.forgetSignedInUser();
    return;
  }
  if (hasIdentity) lastIdentity = null;
  try {
    localStorage.removeItem(SIGNED_IN_USER_KEY);
  } catch {
    // No storage (private mode, tests).
  }
}

export function sessionChangedUnderPage(): boolean {
  return hooks.sessionChangedUnderPage ? hooks.sessionChangedUnderPage() : false;
}
