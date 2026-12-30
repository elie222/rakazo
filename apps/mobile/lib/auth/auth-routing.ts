import type { AuthMode } from "@rakazo/core";
import { router } from "expo-router";
import type { NavigationState } from "expo-router/react-navigation";

export const explicitSignInRoute = {
  pathname: "/sign-in",
  params: { mode: "in" },
} as const;

export function initialAuthMode(requestedMode?: string | string[]): AuthMode {
  return requestedMode === "in" ? "in" : "up";
}

/** Leaves every screen, including the settings sheet at any depth, for sign-in alone.
 * `dismissAll` would only pop the stack in front, so a pushed settings page kept the sheet open. */
export function replaceWithSignIn(
  route: typeof explicitSignInRoute | "/sign-in" = explicitSignInRoute,
) {
  router.dismissTo("/");
  router.replace(route);
}

/** A session reset would discard creation forms and any Settings editor that vetoed dismissal. */
export function pairingBlockedByEditor(stack: NavigationState) {
  return stack.routes.some((route) => route.name === "(settings)" || route.name.startsWith("new-"));
}

/** Pairing changes the session. Back from a resumed share must land in the new inbox. */
export function pairedSessionStack(stack: NavigationState, resumeShare: boolean) {
  // Removing a mounted picker cancels the share. Keep its key and let it close itself if expired.
  const picker = stack.routes.findLast((route) => route.name === "share");
  const routes = [{ name: "index" }];
  if (picker || resumeShare) routes.push(picker ?? { name: "share" });
  return { ...stack, index: routes.length - 1, routes };
}
