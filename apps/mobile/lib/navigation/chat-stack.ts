import type { NavigationState, PartialState } from "expo-router/react-navigation";

export function findChatStack(root: NavigationState | undefined): NavigationState | undefined {
  let state: NavigationState | PartialState<NavigationState> | undefined = root;
  // Expo Router wraps the app's stack in its own root navigator.
  while (state?.stale === false) {
    if (state.type === "stack" && state.routeNames.includes("thread")) return state;
    state = state.routes[state.index]?.state;
  }
}
