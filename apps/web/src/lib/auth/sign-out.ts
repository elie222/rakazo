import { t } from "@lingui/core/macro";
import { useEffect, useRef, useState } from "react";
import {
  endCallBeforeSignOut,
  forgetSignedInUser,
  sessionChangedUnderPage,
} from "../calls/call-runtime-hooks";
import { clearComposerDrafts } from "../composer/composer-draft";
import { desktopBridge } from "../platform/desktop";
import { clearSpaceSelection } from "../query/rpc";
import { authClient } from "./auth";
import { holdSsoAutoStart } from "./sso-auto-start";
import { openSsoPopup } from "./sso-flow";

/** Kept across the reload after a failed sign-out, so the fresh page can say it failed. */
export const LOG_OUT_FAILED_KEY = "rakazo.logOutFailed";
/** The reload after a failed sign-out found the user still signed in. */
let logOutFailed = false;

/**
 * Signs out, then loads a fresh page whether or not it worked, so no call, microphone, pending
 * answer or queued request from this session survives in the page.
 */
export async function signOut(destination: string): Promise<void> {
  // Hang up while the session still exists, so the server-side hang-up is authorized.
  await endCallBeforeSignOut();
  // The account changed while hanging up: signing out now would sign out the other account.
  if (sessionChangedUnderPage()) {
    window.location.reload();
    return;
  }
  // Held before asking: a lost answer can still mean the session ended. A sign-out that really
  // failed reloads signed in, which releases it.
  holdSsoAutoStart();
  const result = await authClient
    .signOut({ fetchOptions: { body: { disableRedirect: true } } })
    .catch(() => null);
  if (result && !result.error) {
    forgetSignedInUser();
    clearSpaceSelection();
    clearComposerDrafts();
    const provider = providerSignOutUrl(result.data);
    const desktop = desktopBridge();
    if (provider && desktop) {
      // Where sign-in ran, so where the provider's session is: the user's browser, or the app's
      // own popup when the browser cannot return to the app.
      if (desktop.sso) window.open(provider, "_blank", "noopener,noreferrer");
      else openSsoPopup(provider);
    }
    window.location.assign(provider && !desktop ? provider : destination);
  } else {
    try {
      sessionStorage.setItem(LOG_OUT_FAILED_KEY, "1");
    } catch {
      // No storage: the page still reloads, without the failure message.
    }
    window.location.reload();
  }
}

/** The identity provider's logout page, when the server returned one for this account. */
function providerSignOutUrl(data: { url?: string } | null): string | null {
  if (!data?.url) return null;
  try {
    return new URL(data.url).protocol === "https:" ? data.url : null;
  } catch {
    return null;
  }
}

/**
 * Called once the page knows its session. A failed sign-out is reported only when the fresh page
 * is still signed in; either way the marker is read once.
 */
export function syncLogOutFailure(signedIn: boolean): void {
  try {
    if (sessionStorage.getItem(LOG_OUT_FAILED_KEY) === null) return;
    sessionStorage.removeItem(LOG_OUT_FAILED_KEY);
  } catch {
    return;
  }
  if (!signedIn) clearComposerDrafts();
  logOutFailed = signedIn;
}

export function useSignOut(destination: string, onError: (message: string) => void) {
  const busy = useRef(false);
  const [signingOut, setSigningOut] = useState(false);

  useEffect(() => {
    if (!logOutFailed) return;
    logOutFailed = false;
    onError(t`Could not log out. Try again.`);
  }, [onError]);

  async function logOut() {
    if (busy.current) return;
    busy.current = true;
    setSigningOut(true);
    // The page is left either way, so it stays busy until then.
    await signOut(destination);
  }

  return { signingOut, logOut };
}
