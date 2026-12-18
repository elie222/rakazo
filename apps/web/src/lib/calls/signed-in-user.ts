import { getGlobalBroadcastChannel } from "better-auth/client";

/**
 * The last signed-in user a tab confirmed. Signing in elsewhere sends no Better Auth message,
 * so other tabs learn of a new account from this key's storage event.
 */
export const SIGNED_IN_USER_KEY = "rakazo.signedInUser";
let watching = false;

export function publishSignedInUser(userId: string | null): void {
  try {
    if (userId === null) localStorage.removeItem(SIGNED_IN_USER_KEY);
    else localStorage.setItem(SIGNED_IN_USER_KEY, userId);
  } catch {
    // No storage (private mode, tests): other tabs still see sign-outs from Better Auth.
  }
}

/**
 * Another tab signed out or confirmed another user: this tab's session lookup may stall or
 * still report the old user, so reload before anything runs with the other session's cookie.
 */
export function watchOtherTabs(
  signedIn: () => string | null | undefined,
  reload: () => void,
): void {
  if (watching) return;
  watching = true;
  getGlobalBroadcastChannel().subscribe((message) => {
    if (message.data?.trigger === "signout" && typeof signedIn() === "string") reload();
  });
  window.addEventListener("storage", (event) => {
    const userId = signedIn();
    if (event.key !== SIGNED_IN_USER_KEY || typeof userId !== "string") return;
    if (event.newValue !== userId) reload();
  });
}
