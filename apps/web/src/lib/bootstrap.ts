import type { AppBootstrap, LabFeature, Me } from "@rakazo/contracts";
import { ATTACHMENT_MAX_BYTES, attachmentMaxBytes, parseLabs } from "@rakazo/contracts";
import { displayIdentityResult } from "@rakazo/core";
import { identityLabels } from "@rakazo/i18n/identity-display";
import { hasSignedInBefore } from "./auth/returning-user";
import { initialBootstrapTarget } from "./bootstrap-target";
import { markOnce } from "./platform/performance";
import { queryClient, spaceQueries } from "./query/query";
import { rpc, selectedSpaceId } from "./query/rpc";
import { reopenLastChat } from "./spaces/last-chat";

let labs: readonly LabFeature[] = [];
let maxUploadSizeBytes = ATTACHMENT_MAX_BYTES;
export function getMaxUploadSizeBytes() {
  return maxUploadSizeBytes;
}
const capabilityListeners = new Set<() => void>();
export function getLabs() {
  return labs;
}
/** Applies a saved Labs list at once, so routes and menus follow without a reload. */
export function setLabs(next: readonly LabFeature[]) {
  labs = next;
  for (const listener of capabilityListeners) listener();
}
export function subscribeLabs(listener: () => void) {
  capabilityListeners.add(listener);
  return () => {
    capabilityListeners.delete(listener);
  };
}

let primedBootstrap: {
  botId?: string;
  /** The linked group the first load asked the server to place; a switch already knows the Space. */
  groupId?: string;
  spaceId?: string;
  promise: Promise<AppBootstrap>;
  /** What this space showed last time, painted while the fresh bootstrap loads. */
  seed?: AppBootstrap;
  /** The seed is this load's own answer, not what an earlier visit saw. */
  seedLoaded?: boolean;
} | null = null;

// Before the router reads the URL, so the first request already names the chat.
reopenLastChat();
const initialTarget = initialBootstrapTarget(
  window.location.pathname,
  Boolean(window.rakazoDesktop),
  hasSignedInBefore(),
);
if (initialTarget) {
  const { botId, groupId } = initialTarget;
  const promise = requestBootstrap(botId, undefined, groupId);
  // Authentication can redirect before Shell consumes this speculative request.
  // Register a rejection handler immediately while preserving rejection for a consumer.
  void promise.catch(() => undefined);
  primedBootstrap = { botId, groupId, promise };
}

/** The speculative first-load bootstrap, left in place for the shell to take. */
export function peekInitialBootstrap(): Promise<AppBootstrap> | undefined {
  // Only the speculative first load may be shared with the subscription gate.
  return primedBootstrap?.spaceId === undefined ? primedBootstrap?.promise : undefined;
}

function primedFor(botId: string | undefined, groupId?: string) {
  const primed = primedBootstrap;
  if (!primed || primed.botId !== botId) return null;
  // The first load also says which Space holds a linked group, so it must have asked about this one.
  if (primed.spaceId === undefined) return primed.groupId === groupId ? primed : null;
  return primed.spaceId === selectedSpaceId() ? primed : null;
}

/** The cached bootstrap a revisited space opens with, if the switch had one. */
export function peekBootstrapSeed(botId?: string): AppBootstrap | undefined {
  return primedFor(botId)?.seed;
}

/** The seed, when it has just loaded and so needs no newer read before it is used. */
export function peekLoadedBootstrap(botId?: string): AppBootstrap | undefined {
  const primed = primedFor(botId);
  return primed?.seedLoaded ? primed.seed : undefined;
}

export function takeInitialBootstrap(botId?: string, groupId?: string) {
  const primed = primedFor(botId, groupId);
  primedBootstrap = null;
  if (primed) {
    if (primed.seed) applyCapabilities(primed.seed);
    return (
      primed.spaceId === undefined ? primed.promise : primed.promise.then(applyCapabilities)
    ).then(displayBootstrap);
  }
  return requestBootstrap(botId, undefined, groupId);
}

function displayBootstrap(bootstrap: AppBootstrap): AppBootstrap {
  return displayIdentityResult(["bootstrap"], bootstrap, identityLabels()) as AppBootstrap;
}

/**
 * Loads another space's bootstrap without selecting that space, and leaves it
 * for the shell to take once the space is selected. Rejects on failure so the
 * caller can fall back to a full reload. A `seed` from an earlier visit lets the
 * shell paint at once while this request refreshes it.
 */
export function primeSpaceBootstrap(
  spaceId: string,
  botId?: string,
  seed?: AppBootstrap,
): Promise<AppBootstrap> {
  const promise = requestBootstrap(botId, spaceId);
  void promise.catch(() => undefined);
  primedBootstrap = { botId, spaceId, promise, seed };
  return promise;
}

/** Lets the shell render a bootstrap that has already loaded at once, instead of first rendering empty. */
export function seedPrimedBootstrap(promise: Promise<AppBootstrap>, loaded: AppBootstrap): void {
  if (primedBootstrap?.promise !== promise) return;
  primedBootstrap.seed = displayBootstrap(loaded);
  primedBootstrap.seedLoaded = true;
}

/** Drops a primed bootstrap nobody will take, so a later shell cannot take another space's. */
export function discardPrimedBootstrap(promise: Promise<AppBootstrap>): void {
  if (primedBootstrap?.promise === promise) primedBootstrap = null;
}

function requestBootstrap(botId?: string, spaceId?: string, groupId?: string) {
  markOnce("rk:renderer:bootstrap-request-start");
  const input = { inbox: true, ...(botId ? { botId } : {}), ...(groupId ? { groupId } : {}) };
  const request = spaceId ? rpc.bootstrap(input, { context: { spaceId } }) : rpc.bootstrap(input);
  return request.then((bootstrap) => {
    markOnce("rk:renderer:bootstrap-response");
    return spaceId === undefined ? applyCapabilities(bootstrap) : bootstrap;
  });
}

function applyCapabilities(bootstrap: AppBootstrap): AppBootstrap {
  applyAccountCapabilities(bootstrap.me);
  return bootstrap;
}

/** Applies what the account allows (Labs, upload size), as a bootstrap does. */
export function applyAccountCapabilities(me: Me) {
  labs = parseLabs(me.labs);
  maxUploadSizeBytes = attachmentMaxBytes(me);
  if (me.userId) {
    const key = spaceQueries(me.userId, null).me.queryKey();
    if (queryClient.getQueryData(key) === undefined) {
      queryClient.setQueryData(key, me);
    }
  }
  for (const listener of capabilityListeners) listener();
}
