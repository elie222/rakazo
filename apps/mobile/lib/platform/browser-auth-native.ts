import { AppState, Linking } from "react-native";

// Keep static named imports of react-native in a local module: dynamic
// `import("react-native")` compiles to `metroImportAll` in Metro, which
// enumerates every getter on react-native (including deprecated
// PushNotificationIOS) and crashes on iOS.
export function openExternalUrl(url: string): Promise<unknown> {
  return Linking.openURL(url);
}

export function subscribeUrl(listener: (url: string) => void): () => void {
  const sub = Linking.addEventListener("url", ({ url }) => listener(url));
  return () => sub.remove();
}

export function subscribeAppState(listener: (state: string) => void): () => void {
  const sub = AppState.addEventListener("change", listener);
  return () => sub.remove();
}
