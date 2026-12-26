import { t } from "@lingui/core/macro";
import { bestEffort } from "@rakazo/logging/best-effort";
import * as SecureStore from "expo-secure-store";
import { artifactCacheSession, matchesStoredLogin } from "../artifacts/artifact-cache-session";
import { restoreParkedPhone, snapshotPhone } from "../devices/paired-phone";
import { resumeLiveNotifications } from "../notifications/live-notifications";
import type { PendingSignOut } from "./api";
import {
  captureApiRequestContext,
  clearStoredValue,
  currentApiBase,
  currentSpaceSelectionGeneration,
  deliverSignOutRecord,
  fetchMobileJson,
  flushPendingSignOut,
  nextSpaceSelectionRequest,
  promotePendingSignOut,
  queueEndpointChange,
  rawSelectedSpaceId,
  rejectAccountSession,
  removePendingSignOut,
  resumeSelectedSpaceNotifications,
  SPACE_KEY,
  SPACE_ROLLBACK_KEY,
  savePendingSignOut,
  selectedSpaceId,
  sendAsSession,
  setCachedApiBase,
  setSelectedSpace,
  spaceSelectionSeq,
  writeStoredValue,
} from "./api";
import type { EndpointResult } from "./endpoint";
import { defaultApiBase, normalizeApiBase } from "./endpoint";
import {
  loadSavedServers,
  MAX_SAVED_SERVERS,
  recordSavedServer,
  removeSavedServer,
  savedServers,
} from "./saved-servers";
import { API_BASE_STORAGE_KEY as ENDPOINT_KEY } from "./server-config";
import { loadServerHeaders, saveServerHeaders, serverHeaders } from "./server-headers";
import type { ServerSession, SignedInAccount } from "./server-sessions";
import {
  currentSessionAccount,
  forgetServerSession,
  invalidateAccountCache,
  loadParkedAccounts,
  loadServerSession,
  noteSessionAccount,
  parkedAccounts,
  saveServerSession,
} from "./server-sessions";
import {
  clearSessionToken,
  currentSessionAccountGeneration,
  currentSessionGeneration,
  holdSessionReads,
  restoreSessionToken,
  sessionSaveInProgress,
  sessionSwitchInProgress,
  settledSessionToken,
  snapshotSessionToken,
  snapshotStoredSessionToken,
} from "./session";

/** The Space last used in each organization on this device, by organization id. */
const ORGANIZATION_SPACES_KEY = "rakazo.org_spaces";
const confirmedSpaceSwitchListeners = new Set<() => void>();
/** Fires when a selection change to another Space is confirmed durable; a
 * rollback after a failed switch, or selecting the same Space again, does not. */
export function subscribeConfirmedSpaceSwitch(listener: () => void): () => void {
  confirmedSpaceSwitchListeners.add(listener);
  return () => {
    confirmedSpaceSwitchListeners.delete(listener);
  };
}
function noteConfirmedSpaceSwitch(): void {
  for (const listener of [...confirmedSpaceSwitchListeners]) listener();
}
async function readSecureItem(
  key: string,
): Promise<{ ok: true; value: string | null } | { ok: false }> {
  try {
    return { ok: true, value: await SecureStore.getItemAsync(key) };
  } catch {
    return { ok: false };
  }
}

/** Check a rejected destination without changing the selected space. A valid session may have no open spaces. */
export async function checkAccountSession(signal: AbortSignal): Promise<void> {
  const context = await captureApiRequestContext(null);
  const { response, body, invalidJson } = await fetchMobileJson<unknown>(
    `${context.apiBase}/api/auth/get-session`,
    { signal, headers: { ...context.headers, origin: "rakazo://" } },
    {},
  );
  if (
    !signal.aborted &&
    (response.status === 401 || (response.status === 200 && !invalidJson && body === null))
  )
    await rejectAccountSession(context);
}

export async function loadApiBase() {
  let apiBase = defaultApiBase();
  const [storedEndpoint, storedSpace] = await Promise.all([
    readSecureItem(ENDPOINT_KEY),
    readSecureItem(SPACE_KEY),
  ]);
  if (storedEndpoint.ok && storedEndpoint.value) {
    const parsed = normalizeApiBase(storedEndpoint.value);
    if (parsed.ok) {
      apiBase = parsed.url;
    }
  }
  await Promise.all([loadServerHeaders(apiBase), loadSavedServers(), loadParkedAccounts()]);
  setCachedApiBase(apiBase);
  if (storedSpace.ok) {
    setSelectedSpace(storedSpace.value ?? "");
    try {
      // A deletion fallback must override the now-invalid saved Space even when
      // the device failed to replace that value before the previous process exited.
      await recoverSpaceRollback(apiBase);
    } catch {
      // Keep any in-memory selection when SecureStore is temporarily unavailable.
    }
  }
  // Only a session kept per server: a parked account waits to be picked, so a relaunch after
  // signing out never opens another account.
  await adoptServerSession(apiBase, "");
  // A revocation left pending by an earlier sign-out or server switch retries on this launch.
  void flushPendingSignOut(true);
  return currentApiBase();
}

// A newer selection can finish persisting before an older write lands.
async function reconcileSpaceWrite(written: string) {
  const live = rawSelectedSpaceId();
  if (live && live !== written) await writeStoredValue(SPACE_KEY, live);
}
// Selection listeners can start roster reads before the new selection is durable.
let pendingSelection: { generation: number; saved: Promise<boolean> } | undefined;
export async function selectionIsDurable(generation: number) {
  if (pendingSelection?.generation === generation && !(await pendingSelection.saved)) return false;
  return generation === currentSpaceSelectionGeneration();
}

export async function selectSpace(id: string, canCommit?: () => boolean) {
  const account = currentSessionAccountGeneration();
  const requestGeneration = nextSpaceSelectionRequest();
  const ownsRequest = () =>
    account === currentSessionAccountGeneration() &&
    requestGeneration === spaceSelectionSeq() &&
    canCommit?.() !== false;
  if (canCommit) {
    // Cancellation during cleanup must leave a durable copy of a rollback-only selection.
    const rollback = await readSecureItem(SPACE_ROLLBACK_KEY);
    if (!rollback.ok || !ownsRequest()) return false;
    const current = selectedSpaceId();
    if (rollback.value && current) {
      if (!(await writeStoredValue(SPACE_KEY, current))) return false;
      await reconcileSpaceWrite(current);
    }
    if (!ownsRequest()) return false;
  }
  if (!(await clearStoredValue(SPACE_ROLLBACK_KEY)) || !ownsRequest()) return false;
  // Claim memory before persisting: recovery paths reconcile against the
  // in-memory selection, so a durable write must never precede its owner.
  const previousSpaceId = rawSelectedSpaceId();
  setSelectedSpace(id);
  // Generation ownership distinguishes A→B→A from "we still own this claim":
  // an ID-only check would treat a later same-id selection as ours.
  const claimGeneration = currentSpaceSelectionGeneration();
  const saved = writeStoredValue(SPACE_KEY, id);
  pendingSelection = { generation: claimGeneration, saved };
  const persisted = await saved;
  if (pendingSelection?.generation === claimGeneration) pendingSelection = undefined;
  if (!persisted) {
    // Roll back the claim and heal durable state: a concurrent recovery may
    // have persisted the rolled-back id after reading it, which would leave
    // restart opening a Space the live session is not using. A newer
    // overlapping selection owns both by now, so only heal a claim we hold.
    if (
      account === currentSessionAccountGeneration() &&
      rawSelectedSpaceId() === id &&
      currentSpaceSelectionGeneration() === claimGeneration
    ) {
      setSelectedSpace(previousSpaceId);
      const rollbackGeneration = currentSpaceSelectionGeneration();
      if (previousSpaceId) await writeStoredValue(SPACE_KEY, previousSpaceId);
      if (previousSpaceId)
        await resumeSelectedSpaceNotifications(previousSpaceId, rollbackGeneration);
    }
    return false;
  }
  if (account !== currentSessionAccountGeneration()) return false;
  await reconcileSpaceWrite(id);
  if (account !== currentSessionAccountGeneration()) return false;
  // Playback belongs to the conversation being left; the listener in voice.ts
  // stops it once a switch to another Space is confirmed. A fallback that
  // failed to persist left its origin pending; this confirmed switch consumes
  // it, so the fallback's retry cannot stop this Space's later playback.
  if ((pendingFallbackSwitchFrom ?? previousSpaceId) !== id) noteConfirmedSpaceSwitch();
  pendingFallbackSwitchFrom = null;
  await resumeSelectedSpaceNotifications(id, claimGeneration);
  return account === currentSessionAccountGeneration();
}
/** Keep requests usable after the server deleted the selected Space but native
 * storage could not replace it. Neutralize any same-endpoint rollback before
 * writing the replacement selection so a cleanup failure cannot leave the new
 * id beside a stale record that recoverSpaceRollback would prefer on restart. */
/** The Space the user was actually on before a fallback adoption that has not
 * landed yet; a retry that persists must still count as leaving it. */
let pendingFallbackSwitchFrom: string | null = null;
export async function adoptDeletedSpaceFallback(id: string): Promise<boolean> {
  const previousSpaceId = rawSelectedSpaceId();
  if (pendingFallbackSwitchFrom === null && previousSpaceId !== id) {
    pendingFallbackSwitchFrom = previousSpaceId;
  }
  setSelectedSpace(id);
  // Same ownership as selectSpace: a newer selection during the token read wins.
  const claimGeneration = currentSpaceSelectionGeneration();
  const account = currentSessionAccountGeneration();
  const ownsClaim = () =>
    account === currentSessionAccountGeneration() &&
    claimGeneration === currentSpaceSelectionGeneration();
  // An outstanding storage operation can land after a newer choice is already durable.
  async function saveFallbackRollback() {
    const saved = await saveSpaceRollback(id);
    if (saved && !ownsClaim() && account === currentSessionAccountGeneration()) {
      await clearStoredValue(SPACE_ROLLBACK_KEY);
    }
    return saved;
  }
  // Neutralize any same-endpoint rollback before writing SPACE_KEY. Writing the
  // selection first can leave it beside a stale record that recoverSpaceRollback
  // would prefer on restart if later cleanup fails.
  const rollbackNeutralized =
    (await clearStoredValue(SPACE_ROLLBACK_KEY)) || (ownsClaim() && (await saveFallbackRollback()));
  if (!ownsClaim()) return false;
  const written = rollbackNeutralized && (await writeStoredValue(SPACE_KEY, id));
  if (!ownsClaim()) {
    if (written && account === currentSessionAccountGeneration()) await reconcileSpaceWrite(id);
    return false;
  }
  // Playback belongs to the conversation being left; the fallback too is a
  // confirmed switch once it durably adopts another Space. A failed attempt
  // already claimed the replacement in memory, so the Space remembered before
  // the first attempt, not the claim, decides whether one was left behind.
  if (written) {
    // SPACE_KEY is authoritative; drop a rollback we may have written only to
    // overwrite a stale record (best-effort).
    await clearStoredValue(SPACE_ROLLBACK_KEY);
    if (!ownsClaim()) return false;
    if ((pendingFallbackSwitchFrom ?? previousSpaceId) !== id) noteConfirmedSpaceSwitch();
    pendingFallbackSwitchFrom = null;
    await resumeSelectedSpaceNotifications(id, claimGeneration);
    return true;
  }
  // Clear before saving recovery: an empty selection lets startup resolve the
  // server default even when the recovery record cannot be written.
  const staleSelectionCleared = await clearStoredValue(SPACE_KEY);
  if (!ownsClaim()) {
    if (staleSelectionCleared && account === currentSessionAccountGeneration())
      await reconcileSpaceWrite("");
    return false;
  }
  const recoverySaved = await saveFallbackRollback();
  if (!ownsClaim()) return false;
  await resumeSelectedSpaceNotifications(id, claimGeneration);
  if (!ownsClaim()) return false;
  // Only treat a cleared selection as durable success when no same-endpoint
  // rollback remains to override it after restart.
  const durable =
    recoverySaved || (staleSelectionCleared && (await clearStoredValue(SPACE_ROLLBACK_KEY)));
  if (!ownsClaim()) return false;
  if (durable && (pendingFallbackSwitchFrom ?? previousSpaceId) !== id) {
    noteConfirmedSpaceSwitch();
  }
  if (durable) pendingFallbackSwitchFrom = null;
  return durable;
}
export async function selectInitialSpace(id: string) {
  if (selectedSpaceId()) return true;
  return selectSpace(id);
}
/** Accept both inbox replies together, including recovery that cleared a stale selection. */
export async function acceptInboxSpace(
  selection: number,
  rosterId: string,
  accountSpaceId: string,
) {
  if (!(await selectionIsDurable(selection))) return false;
  if (selection !== currentSpaceSelectionGeneration()) return false;
  // Two default-space reads can straddle a membership change. Surface a retryable load failure.
  const current = selectedSpaceId();
  if (rosterId !== accountSpaceId || (current && rosterId !== current))
    throw new Error(t`Could not load bots`);
  if (current) return true;
  if (!(await selectInitialSpace(accountSpaceId))) {
    throw new Error(t`Could not save the default space`);
  }
  return currentSpaceSelectionGeneration() === selection + 1 && selectedSpaceId() === rosterId;
}
export async function loadOrganizationSpaces(): Promise<Record<string, string>> {
  try {
    const parsed: unknown = JSON.parse(
      (await SecureStore.getItemAsync(ORGANIZATION_SPACES_KEY)) || "{}",
    );
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? Object.fromEntries(
          Object.entries(parsed).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        )
      : {};
  } catch {
    return {};
  }
}
export async function rememberOrganizationSpace(
  organizationId: string,
  spaceId: string,
): Promise<void> {
  const account = currentSessionAccountGeneration();
  const spaces = await loadOrganizationSpaces();
  if (account !== currentSessionAccountGeneration()) return;
  await writeStoredValue(
    ORGANIZATION_SPACES_KEY,
    JSON.stringify({ ...spaces, [organizationId]: spaceId }),
  );
}
export async function clearSpace(): Promise<boolean> {
  const organizationsCleared = await clearStoredValue(ORGANIZATION_SPACES_KEY);
  const spaceCleared = await clearStoredValue(SPACE_KEY);
  const rollbackCleared = await clearStoredValue(SPACE_ROLLBACK_KEY);
  if (!organizationsCleared || !spaceCleared || !rollbackCleared) return false;
  setSelectedSpace("");
  return true;
}
async function snapshotSpace(): Promise<{ ok: true; value: string } | { ok: false }> {
  if (rawSelectedSpaceId()) return { ok: true, value: rawSelectedSpaceId() };
  try {
    return { ok: true, value: (await SecureStore.getItemAsync(SPACE_KEY)) ?? "" };
  } catch {
    return { ok: false };
  }
}
/**
 * Hangs up an active call while its session can still authorize the hang-up. Set by the call
 * module; a server switch runs it before it discards the old server's session, which would
 * otherwise leave the old server holding an answered call with no marker.
 */
let hangUpBeforeCredentialsCleared: (() => Promise<void>) | undefined;
/** Registers (or clears) the hang-up that runs before an endpoint change clears credentials. */
export function configureSessionEndHangUp(hangUp: (() => Promise<void>) | undefined): void {
  hangUpBeforeCredentialsCleared = hangUp;
}
type ClearedCredentials = {
  previousToken: string;
  previousSpace: string;
  previousPhone?: string;
  /** A stored session the device stopped sending, recorded for revocation before it is discarded. */
  pendingSignOut: PendingSignOut | undefined;
  /** The session in use, kept for the previous server so switching back needs no sign-in. */
  parked: boolean;
  /** The account it was kept as; undefined when the session never reported one. */
  account: SignedInAccount | undefined;
};
/**
 * Clears session + space for an endpoint change, keeping the session for the previous server.
 * Restores both if either wipe fails. The session it clears is the one it keeps: a sign-in during
 * the hang-up is read here, and any session change after that read stops the switch before it
 * clears anything.
 */
async function clearCredentialsForEndpointChange(
  previous: string,
  previousHeaders: Record<string, string>,
  forAccount: boolean,
  previousToken: string,
  phone: string | undefined,
): Promise<({ ok: true } & ClearedCredentials) | { ok: false; result: EndpointResult }> {
  const generation = currentSessionGeneration();
  // A failed save or wipe can leave a token stored that reads as no session. A restart would send
  // it again, so the switch revokes it, but keeps and restores only the session in use.
  const revokedToken = previousToken
    ? { ok: true, value: previousToken }
    : await snapshotStoredSessionToken();
  // Read with the token: a session change after this stops the switch below.
  const account = currentSessionAccount(previous);
  // An unreadable session is not an empty one: clearing now could strand a live session
  // with no copy kept, so the switch stops before touching anything. An account switch lists the
  // session it keeps by its account, so one never reported would be kept with no way back to it.
  if (!revokedToken.ok || (forAccount && previousToken && !account)) {
    return {
      ok: false,
      result: { ok: false, error: t`Could not save the previous server session` },
    };
  }
  let pendingSignOut: PendingSignOut | undefined;
  if (!previousToken && revokedToken.value) {
    // Recorded before the old credentials are discarded, so a process kill cannot lose both —
    // but provisionally: a retry must not revoke a session a rolled-back switch still uses.
    pendingSignOut = {
      apiBase: previous,
      token: revokedToken.value,
      headers: previousHeaders,
      recordedAt: Date.now(),
      provisional: true,
    };
    if (!(await savePendingSignOut(pendingSignOut))) {
      // Without the record the old server keeps its session, so the switch cannot proceed.
      return {
        ok: false,
        result: { ok: false, error: t`Could not save the previous server session` },
      };
    }
  }
  let parked = false;
  // Until the clear the device still holds the recorded session.
  const failed = async (restored: RestoredLogin = { token: revokedToken.value }) => {
    await settleRolledBack({ previousToken, pendingSignOut, parked, account }, previous, restored);
    return {
      ok: false as const,
      result: { ok: false as const, error: t`Could not clear the previous server session` },
    };
  };
  // Captured before the read, so a selection made during it cannot pass as the one read.
  const spaceGeneration = currentSpaceSelectionGeneration();
  const previousSpace = await snapshotSpace();
  if (!previousSpace.ok) return failed();
  const kept: ServerSession = {
    token: previousToken,
    spaceId: previousSpace.value,
    organizationSpaces: await loadOrganizationSpaces(),
    phone,
  };
  if (generation !== currentSessionGeneration()) return failed({ token: "" });
  if (kept.token) {
    parked = await parkSession(previous, previousHeaders, kept, account);
    // Without the kept copy the session would be lost, so the switch cannot proceed.
    if (!parked) {
      return {
        ok: false,
        result: { ok: false, error: t`Could not save the previous server session` },
      };
    }
  }
  const rollbackReady = previousSpace.value
    ? await saveSpaceRollback(previousSpace.value)
    : await clearStoredValue(SPACE_ROLLBACK_KEY);
  if (!rollbackReady) return failed();
  // A Space picked since the read is the one to return to.
  let keptSelection = spaceGeneration;
  while (parked && currentSpaceSelectionGeneration() !== keptSelection) {
    keptSelection = currentSpaceSelectionGeneration();
    kept.spaceId = rawSelectedSpaceId();
    if (!(await saveServerSession(previous, previousHeaders, kept, account))) return failed();
  }
  // Checked in the same tick as the clear: a session saved after the read has no record.
  if (generation !== currentSessionGeneration()) {
    // An earlier failed switch may have left the rollback as the selection's only stored copy.
    let kept = true;
    if (previousSpace.value && currentSpaceSelectionGeneration() === spaceGeneration) {
      kept = await writeStoredValue(SPACE_KEY, previousSpace.value);
      // A selection made during a write may have landed first; store the live one again until a
      // write completes with no selection made during it.
      let written = spaceGeneration;
      while (currentSpaceSelectionGeneration() !== written) {
        written = currentSpaceSelectionGeneration();
        kept = rawSelectedSpaceId()
          ? await writeStoredValue(SPACE_KEY, rawSelectedSpaceId())
          : await clearStoredValue(SPACE_KEY);
      }
    }
    if (kept) await clearStoredValue(SPACE_ROLLBACK_KEY);
    return failed();
  }
  const sessionCleared = await clearSessionToken();
  setSelectedSpace("");
  const spaceCleared = await clearStoredValue(SPACE_KEY);
  // The clear is the only session change allowed. A sign-in during it saved a session for the old
  // server: the switch must not carry it to the new one, and a restore would overwrite it.
  if (currentSessionGeneration() !== generation + 1) {
    // The sign-in replaced the kept session on that server, so the kept copy is revoked.
    if (parked) await revokeServerSession(previous, previousHeaders, account?.userId);
    return failed({ token: "" });
  }
  if (sessionCleared && spaceCleared) {
    return {
      ok: true,
      previousToken,
      previousSpace: previousSpace.value,
      previousPhone: kept.phone,
      pendingSignOut,
      parked,
      account,
    };
  }

  return failed(await restoreCredentials(kept.token, kept.spaceId, kept.phone));
}
/**
 * Settles what a rolled-back switch set aside. The rollback restores only the session in use, and
 * only a restore that stored it removes its revocation record or its kept copy. Any other record
 * stays provisional: the next retry delivers it, unless that token is the active session again. A
 * kept copy the restore could not store again is adopted on the next launch.
 */
async function settleRolledBack(
  cleared: Pick<ClearedCredentials, "previousToken" | "pendingSignOut" | "parked" | "account">,
  previous: string,
  restored: RestoredLogin,
): Promise<void> {
  const record = cleared.pendingSignOut;
  if (record && record.token === restored.token) await removePendingSignOut(record);
  if (!restored.token || restored.token !== cleared.previousToken) return;
  // The restored session is the same account, so a switch before `me` answers parks it as itself.
  if (cleared.account) noteSessionAccount(currentSessionGeneration(), previous, cleared.account);
  if (cleared.parked) await releaseKeptLogin(previous, cleared.account?.userId, restored);
}
/** Rolls back an endpoint change that cleared credentials, settling what it set aside. */
async function rollBackEndpointChange(
  cleared: ClearedCredentials | undefined,
  previous: string,
): Promise<void> {
  if (!cleared) return;
  const restored = await restoreCredentials(
    cleared.previousToken,
    cleared.previousSpace,
    cleared.previousPhone,
  );
  await settleRolledBack(cleared, previous, restored);
}
/**
 * Keeps an account's session for switching back. A different session kept for it before is
 * replaced, so it is revoked: nothing else would ever send it again.
 */
async function parkSession(
  apiBase: string,
  headers: Record<string, string>,
  session: ServerSession,
  account: SignedInAccount | undefined,
): Promise<boolean> {
  const existing = await loadServerSession(apiBase, account?.userId);
  if (!existing.ok || !(await saveServerSession(apiBase, headers, session, account))) return false;
  if (existing.value && existing.value.token !== session.token) {
    await revokeSession(apiBase, headers, existing.value.token);
  }
  return true;
}
/**
 * Records a session's revocation and starts delivering it; false when it could not be recorded,
 * in which case it is still tried once.
 */
async function revokeSession(
  apiBase: string,
  headers: Record<string, string>,
  token: string,
): Promise<boolean> {
  const record: PendingSignOut = { apiBase, token, headers, recordedAt: Date.now() };
  const recorded = await savePendingSignOut(record);
  void deliverSignOutRecord(record, recorded);
  return recorded;
}
/** Revokes and forgets the session kept for an account (or, without one, a server) not in use. */
export async function revokeServerSession(
  apiBase: string,
  headers: Record<string, string>,
  userId = "",
): Promise<boolean> {
  const kept = await loadServerSession(apiBase, userId);
  if (!kept.ok) return false;
  if (kept.value && !(await revokeSession(apiBase, headers, kept.value.token))) return false;
  if (userId) invalidateAccountCache(apiBase, userId);
  // An account listed without a session is still unlisted.
  return (!kept.value && !userId) || forgetServerSession(apiBase, userId);
}
/** Revokes every session kept on a server: the one kept per server and each parked account's. */
async function revokeServerSessions(
  apiBase: string,
  headers: Record<string, string>,
): Promise<boolean> {
  let revoked = await revokeServerSession(apiBase, headers);
  for (const account of parkedAccounts().filter((entry) => entry.apiBase === apiBase)) {
    revoked = (await revokeServerSession(apiBase, account.headers, account.userId)) && revoked;
  }
  if (revoked) invalidateAccountCache(apiBase);
  return revoked;
}
/**
 * Revokes every session this device keeps besides the one in use, on every server: signing out of
 * all accounts. False when one could not be; the rest are still revoked.
 */
export async function revokeParkedSessions(): Promise<boolean> {
  let revoked = true;
  for (const account of [...parkedAccounts()]) {
    revoked =
      (await revokeServerSession(account.apiBase, account.headers, account.userId)) && revoked;
  }
  for (const server of [{ apiBase: defaultApiBase(), headers: {} }, ...savedServers()]) {
    revoked = (await revokeServerSession(server.apiBase, server.headers)) && revoked;
  }
  return revoked;
}
/**
 * Signs back in to the server a switch moved to with the session kept for it, if any. Runs after
 * the switch committed, so the session is never sent to another server. A session that could only
 * be restored in memory stays kept: per server for the next launch to adopt, an account's for
 * sign-in to offer.
 */
async function resumeServerSession(apiBase: string, userId: string): Promise<void> {
  const kept = await loadServerSession(apiBase, userId);
  if (!kept.ok || !kept.value) return;
  const listed = parkedAccounts().find(
    (entry) => entry.apiBase === apiBase && entry.userId === userId,
  );
  const restoring = restoreCredentials(kept.value.token, kept.value.spaceId, kept.value.phone);
  // The restore starts a new session generation before it first waits; a later save starts another.
  const generation = currentSessionGeneration();
  // Record the target identity before `restoreSessionToken` publishes readiness and remounts Home,
  // so `useInbox` bootstraps from this account's cached snapshot on frame 1.
  if (listed) {
    noteSessionAccount(generation, apiBase, {
      userId: listed.userId,
      email: listed.email,
    });
  }
  const restored = await restoring;
  const organizations = JSON.stringify(kept.value.organizationSpaces);
  const saved = await writeStoredValue(ORGANIZATION_SPACES_KEY, organizations);
  if (
    (!restored.token || restored.pendingPhone) &&
    kept.value.phone &&
    generation === currentSessionGeneration()
  ) {
    // A pending restore can span more than one token replacement. Preserve the
    // same opaque namespace as the unsent queue, without copying a new bearer.
    const phoneNamespace = await bestEffort(
      "keep the phone's login",
      artifactCacheSession(kept.value.token),
    );
    if (phoneNamespace && generation === currentSessionGeneration() && (!userId || listed))
      await saveServerSession(
        apiBase,
        listed?.headers ?? {},
        { ...kept.value, phoneNamespace },
        listed,
      );
  }
  if (saved && restored.token && generation === currentSessionGeneration())
    await releaseKeptLogin(apiBase, userId, restored);
}
/**
 * Settles a session kept for the server the app opens on, at a switch or at launch after a switch
 * that stopped part way: it becomes the session when there is none. `account` names the account to
 * sign back in to; null signs in to none, "" only the session kept per server, and undefined
 * (a switch to the server) that session, else the account last used there. A per-server session
 * another one replaced is revoked; a parked account stays parked beside the one in use.
 */
async function adoptServerSession(apiBase: string, account?: string | null): Promise<void> {
  if (account === null) return;
  let userId = account ?? "";
  let kept = await loadServerSession(apiBase, userId);
  if (!kept.ok) return;
  if (!kept.value && account === undefined) {
    const lastUsed = parkedAccounts().find((entry) => entry.apiBase === apiBase);
    if (!lastUsed) return;
    userId = lastUsed.userId;
    kept = await loadServerSession(apiBase, userId);
    if (!kept.ok) return;
  }
  if (!kept.value) {
    // An account listed without a session (the app stopped between the two writes) is unlisted.
    if (userId) await forgetServerSession(apiBase, userId);
    return;
  }
  const generation = currentSessionGeneration();
  const stored = await snapshotStoredSessionToken();
  if (!stored.ok) return;
  if (!stored.value) {
    await resumeServerSession(apiBase, userId);
    return;
  }
  // A recovered replacement can already authorize requests while disk still names its predecessor.
  const active = kept.value.phone ? await snapshotSessionToken() : stored;
  if (!active.ok || !active.value) return;
  const current = kept.value.phone
    ? await matchesStoredLogin(active.value, kept.value.token, kept.value.phoneNamespace)
    : stored.value === kept.value.token;
  if (current === undefined || generation !== currentSessionGeneration()) return;
  if (current) {
    // The first phone read reconciles both copies. App startup needs only the login.
    if (!kept.value.phone) await forgetServerSession(apiBase, userId);
  } else if (!userId) await revokeServerSession(apiBase, serverHeaders(apiBase));
}
/**
 * Removes a server from the list and signs out of the session kept for it. False when either could
 * not be done; the server then stays listed.
 */
export async function forgetSavedServer(apiBase: string): Promise<boolean> {
  const headers = savedServers().find((entry) => entry.apiBase === apiBase)?.headers ?? {};
  if (!(await revokeServerSessions(apiBase, headers))) return false;
  return removeSavedServer(apiBase);
}
type RestoredLogin = { token: string; pendingPhone?: Promise<boolean> };

/** A slow phone write must neither delay sign-in nor discard a later switch's copy. */
async function releaseKeptLogin(
  apiBase: string,
  userId: string | undefined,
  restored: RestoredLogin,
) {
  if (!restored.pendingPhone) return forgetServerSession(apiBase, userId);
  const account = currentSessionAccountGeneration();
  void bestEffort(
    "finish restoring this phone",
    restored.pendingPhone.then(async (saved) => {
      if (!saved) return;
      await settledSessionToken();
      if (account === currentSessionAccountGeneration() && !sessionSwitchInProgress())
        await forgetServerSession(apiBase, userId);
    }),
  );
}

/** An empty token means only memory holds the login and a restart would lose it. */
async function restoreCredentials(
  previousToken: string,
  previousSpace: string,
  phone?: string,
): Promise<RestoredLogin> {
  const restoring = previousToken ? restoreSessionToken(previousToken) : true;
  const generation = currentSessionGeneration();
  let persisted = await restoring;
  if (!persisted) {
    // A clear that failed too may have left the token stored, where a restart still finds it.
    const stored = await snapshotStoredSessionToken();
    persisted = stored.ok && stored.value === previousToken;
  }
  let saved = false;
  const saving =
    previousToken && phone && generation === currentSessionGeneration()
      ? restoreParkedPhone(phone).then((ok) => {
          saved = ok;
          return ok;
        })
      : undefined;
  if (previousSpace) {
    setSelectedSpace(previousSpace);
    try {
      await SecureStore.setItemAsync(SPACE_KEY, previousSpace);
      await clearStoredValue(SPACE_ROLLBACK_KEY);
    } catch {
      // The endpoint-bound rollback record restores this selection after restart.
    }
  }
  if (previousToken) {
    await resumeLiveNotifications(currentApiBase(), previousToken, previousSpace).catch(
      () => undefined,
    );
  }
  return { token: persisted ? previousToken : "", pendingPhone: saved ? undefined : saving };
}
async function saveSpaceRollback(spaceId: string): Promise<boolean> {
  return writeStoredValue(
    SPACE_ROLLBACK_KEY,
    JSON.stringify({ apiBase: currentApiBase(), spaceId }),
  );
}
async function recoverSpaceRollback(apiBase: string) {
  const stored = await SecureStore.getItemAsync(SPACE_ROLLBACK_KEY);
  if (!stored) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    await clearStoredValue(SPACE_ROLLBACK_KEY);
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    await clearStoredValue(SPACE_ROLLBACK_KEY);
    return;
  }
  const rollback = parsed as { apiBase?: unknown; spaceId?: unknown };
  if (rollback.apiBase !== apiBase || typeof rollback.spaceId !== "string" || !rollback.spaceId) {
    await clearStoredValue(SPACE_ROLLBACK_KEY);
    return;
  }
  setSelectedSpace(rollback.spaceId);
  if (await writeStoredValue(SPACE_KEY, rollback.spaceId)) {
    await clearStoredValue(SPACE_ROLLBACK_KEY);
    return;
  }
  // Could not replace the selection yet. Drop the deleted id so startup RPCs
  // are not scoped to an inaccessible Space; keep the recovery record.
  await clearStoredValue(SPACE_KEY);
}
/**
 * Runs an endpoint change. A switch first hangs up an active call while the old server's session
 * can still authorize the hang-up, then changes servers while session reads wait for the result.
 */
function changeEndpoint(
  url: string,
  change: (
    previous: string,
    switching: boolean,
    headers: Record<string, string>,
    cleared?: ClearedCredentials,
  ) => Promise<EndpointResult>,
  switchingAccount = false,
): Promise<EndpointResult> {
  return queueEndpointChange(url, async (previous, switching) => {
    // An account switch on the same server ends the session in use just as a server switch does.
    if (!switching && !switchingAccount)
      return change(previous, switching, serverHeaders(previous));
    if (hangUpBeforeCredentialsCleared)
      await bestEffort("server switch call hang-up", hangUpBeforeCredentialsCleared());
    // Keep chat on the current login while its phone is being read. Only hold reads
    // across the actual credential change, never across an optional cache read.
    const generation = currentSessionGeneration();
    const login = sessionSaveInProgress() ? undefined : await snapshotSessionToken();
    if (!login?.ok) return { ok: false, error: t`Could not save the previous server session` };
    const phone = login.value ? await snapshotPhone(previous) : undefined;
    if ((phone && !phone.ok) || generation !== currentSessionGeneration())
      return { ok: false, error: t`Could not clear the previous server session` };
    const headers = serverHeaders(previous);
    return holdSessionReads(async () => {
      const result = await clearCredentialsForEndpointChange(
        previous,
        headers,
        switchingAccount,
        login.value,
        phone?.value,
      );
      if (!result.ok) return result.result;
      return change(previous, switching, headers, result);
    });
  });
}
/** Finishes a committed switch: the previous server stops notifying, the new one's session returns. */
async function enterServer(
  cleared: ClearedCredentials | undefined,
  previous: string,
  previousHeaders: Record<string, string>,
  entered: string,
  account?: string | null,
): Promise<void> {
  if (cleared?.pendingSignOut) await promotePendingSignOut(cleared.pendingSignOut);
  if (!cleared) return;
  await clearStoredValue(ORGANIZATION_SPACES_KEY);
  // That server stops notifying this device; switching back registers again. Not retried: an
  // unreachable server keeps notifying until the next switch back and away.
  if (cleared.parked) {
    const ending = bestEffort(
      "end push on the server switched away from",
      sendAsSession(
        { apiBase: previous, token: cleared.previousToken, headers: previousHeaders },
        "/rpc/notifications/unregisterPush",
      ).then((outcome) => {
        if (outcome !== "delivered")
          throw new Error("The server switched away from did not answer");
      }),
    );
    endingPush.set(previous, ending);
    void ending.finally(() => {
      if (endingPush.get(previous) === ending) endingPush.delete(previous);
    });
  }
  // A quick switch back waits for that, so it cannot undo the registration made on return.
  await endingPush.get(entered);
  await adoptServerSession(entered, account);
}
/** Push registrations still being ended, by server, from switches away. */
const endingPush = new Map<string, Promise<unknown>>();
/**
 * `account` is the parked account to sign back in to; see `adoptServerSession`. Given one, the
 * session in use is parked even when the server stays the same.
 */
export async function saveApiBase(
  input: string,
  headers: Record<string, string> = {},
  account?: string | null,
): Promise<EndpointResult> {
  const parsed = normalizeApiBase(input);
  if (!parsed.ok) return parsed;
  if (parsed.url === defaultApiBase() && Object.keys(headers).length === 0) {
    return resetApiBase(account);
  }
  return changeEndpoint(
    parsed.url,
    async (previous, switching, previousHeaders, cleared) => {
      if (!(await saveServerHeaders(parsed.url, headers))) {
        await rollBackEndpointChange(cleared, previous);
        return { ok: false, error: t`Could not save the server URL` };
      }
      try {
        await SecureStore.setItemAsync(ENDPOINT_KEY, parsed.url);
      } catch {
        await saveServerHeaders(previous, previousHeaders);
        await rollBackEndpointChange(cleared, previous);
        return { ok: false, error: t`Could not save the server URL` };
      }
      setCachedApiBase(parsed.url);
      await clearStoredValue(SPACE_ROLLBACK_KEY);
      await enterServer(cleared, previous, previousHeaders, parsed.url, account);
      await rememberServers(switching ? previous : undefined, previousHeaders, parsed.url, headers);
      return parsed;
    },
    account !== undefined,
  );
}
export async function resetApiBase(account?: string | null): Promise<EndpointResult> {
  const url = defaultApiBase();
  return changeEndpoint(
    url,
    async (previous, switching, previousHeaders, cleared) => {
      try {
        await SecureStore.deleteItemAsync(ENDPOINT_KEY);
      } catch {
        if (cleared) {
          await rollBackEndpointChange(cleared, previous);
          return { ok: false, error: t`Could not clear the custom server URL` };
        }
      }
      if (!(await saveServerHeaders(url, {}))) {
        if (await writeStoredValue(ENDPOINT_KEY, previous)) {
          await rollBackEndpointChange(cleared, previous);
        } else {
          // Without the old server URL stored again, the next launch opens the default server, so
          // this launch follows it too, as a switch that committed: the old session stays kept for
          // that server and a later sign-in's token is never sent to another server.
          setCachedApiBase(url);
          await enterServer(cleared, previous, previousHeaders, url, account);
        }
        return { ok: false, error: t`Could not clear the custom server URL` };
      }
      setCachedApiBase(url);
      await clearStoredValue(SPACE_ROLLBACK_KEY);
      await enterServer(cleared, previous, previousHeaders, url, account);
      if (switching) await rememberServers(previous, previousHeaders);
      return { ok: true, url };
    },
    account !== undefined,
  );
}
/**
 * Lists the server a switch left, so one set up before the list existed can be returned to, and
 * the one it moved to. Runs only after the switch committed; the list is a convenience, so a
 * write that fails leaves the switch standing.
 */
async function rememberServers(
  left: string | undefined,
  leftHeaders: Record<string, string>,
  entered?: string,
  enteredHeaders: Record<string, string> = {},
): Promise<void> {
  // A server pushed off the list can no longer be switched back to, so the session kept per server
  // is revoked first: once the shorter list is saved, nothing would find it again. Parked accounts
  // keep their server's headers and stay listed on their own.
  const top = new Set([entered, left]);
  const staying = savedServers().filter((entry) => !top.has(entry.apiBase));
  const room =
    MAX_SAVED_SERVERS -
    [entered, left].filter((apiBase) => apiBase && apiBase !== defaultApiBase()).length;
  for (const dropped of staying.slice(Math.max(room, 0))) {
    if (!(await revokeServerSession(dropped.apiBase, dropped.headers))) return;
  }
  if (left) await recordSavedServer(left, leftHeaders, { keepHeaders: true });
  if (entered) await recordSavedServer(entered, enteredHeaders);
}
/**
 * Switches to a parked account, on its own server or another, like a server switch: the session in
 * use is parked for its account and anything tied to it ends. `userId` null parks the session in
 * use and signs in to none, so another account can sign in on the same server.
 */
export function switchAccount(
  server: { apiBase: string; headers: Record<string, string> },
  userId: string | null,
): Promise<EndpointResult> {
  return saveApiBase(server.apiBase, server.headers, userId);
}
