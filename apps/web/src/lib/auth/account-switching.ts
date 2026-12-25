import type { SwitchableAccount } from "@rakazo/contracts";
import { switchableAccountsSchema } from "@rakazo/contracts";
import { readBoundedJsonResponse } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import {
  endCallBeforeSignOut,
  forgetSignedInUser,
  sessionChangedUnderPage,
} from "../calls/call-session";
import { clearComposerDrafts } from "../composer/composer-draft";
import { clearSpaceSelection } from "../query/rpc";
import { cancelSsoFlow } from "./sso-flow";

/** Kept for the sign-in page: it stays open for this signed-in user, who is adding another. */
const ADDING_ACCOUNT_KEY = "rakazo.addingAccountFrom";

/**
 * The other accounts this browser is signed in to, or null when the server cannot switch
 * accounts (an older server behind a newer desktop app), so the menu offers nothing.
 */
export async function fetchSwitchableAccounts(): Promise<SwitchableAccount[] | null> {
  const response = await bestEffort(
    "list switchable accounts",
    fetch("/api/auth/account-switching/accounts", { signal: AbortSignal.timeout(8_000) }),
  );
  if (!response?.ok) {
    await response?.body?.cancel().catch(() => undefined);
    return null;
  }
  const parsed = switchableAccountsSchema.safeParse(
    await bestEffort(
      "read switchable accounts",
      readBoundedJsonResponse<unknown>(response, 64 * 1024),
    ),
  );
  return parsed.success ? parsed.data : null;
}

/** Leaves this page for a fresh one, so nothing from the account left behind runs on. */
async function leavePage(): Promise<boolean> {
  await endCallBeforeSignOut();
  if (!sessionChangedUnderPage()) return true;
  window.location.reload();
  return false;
}

export async function switchAccount(account: SwitchableAccount, currentUserId: string) {
  if (!(await leavePage())) return;
  const response = await bestEffort(
    "switch account",
    fetch("/api/auth/account-switching/switch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: account.id }),
    }),
  );
  await response?.body?.cancel().catch(() => undefined);
  if (response?.ok) {
    // Other tabs reload now rather than act as the account left until this page loads.
    forgetSignedInUser();
    clearSpaceSelection();
    clearComposerDrafts();
    window.location.assign("/app");
  } else if (response?.status === 401) {
    // That account's sign-in ended; signing in again adds it back.
    await openSignIn(currentUserId);
  } else {
    window.location.reload();
  }
}

/** Opens sign-in while staying signed in; the new account becomes the one in use. */
export async function addAccount(currentUserId: string): Promise<void> {
  if (await leavePage()) await openSignIn(currentUserId);
}

async function openSignIn(currentUserId: string) {
  // A sign-in made before switching existed is kept too, so adding does not replace it. Without
  // that, signing in would sign this account out, so the page stays as it is.
  const kept = await bestEffort(
    "remember the current account",
    fetch("/api/auth/account-switching/remember", { method: "POST" }),
  );
  await kept?.body?.cancel().catch(() => undefined);
  if (!kept?.ok) {
    window.location.reload();
    return;
  }
  try {
    sessionStorage.setItem(ADDING_ACCOUNT_KEY, currentUserId);
  } catch {
    // Without storage the sign-in page sends this user back to the app.
  }
  window.location.assign("/sign-in");
}

/** Whether the sign-in page stays open for this signed-in user because they are adding one. */
export function isAddingAccount(userId: string): boolean {
  try {
    if (sessionStorage.getItem(ADDING_ACCOUNT_KEY) === userId) return true;
    sessionStorage.removeItem(ADDING_ACCOUNT_KEY);
  } catch {
    // No storage: nothing is being added.
  }
  return false;
}

/** Leaves sign-in when the account already in use signed in again, as no other account arrives. */
export function finishAddingAccount(signedInUserId: string): void {
  try {
    if (sessionStorage.getItem(ADDING_ACCOUNT_KEY) !== signedInUserId) return;
  } catch {
    return;
  }
  cancelAddingAccount();
}

export function cancelAddingAccount(): void {
  cancelSsoFlow();
  try {
    sessionStorage.removeItem(ADDING_ACCOUNT_KEY);
  } catch {
    // Nothing was kept.
  }
  window.location.assign("/app");
}
