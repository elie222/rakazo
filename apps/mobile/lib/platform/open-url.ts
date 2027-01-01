import { t } from "@lingui/core/macro";
import { bestEffort } from "@rakazo/logging/best-effort";
import { Linking, Platform } from "react-native";

/** Opens a link outside the app. A link that could not open is logged. */
export async function openExternalUrl(url: string): Promise<void> {
  await openWebPage(url);
}

/** Opens a page a sign-in waits on. Rejects when it could not open, so the caller stops waiting. */
export async function openSignInUrl(url: string): Promise<void> {
  if (!(await openWebPage(url))) throw new Error(t`Could not open the sign-in page. Try again.`);
}

/**
 * The system can refuse even a web page (no default browser, restrictions, an app switch in
 * progress), so a web page then opens in the in-app browser. Only a web address reaches the
 * opener: another scheme can start an app or a privileged action. Resolves false if nothing opened.
 */
async function openWebPage(url: string): Promise<boolean> {
  if (!/^https?:\/\//i.test(url)) return false;
  const opened = await bestEffort(
    "open link",
    // The executor turns an opener that throws synchronously into a rejection.
    new Promise((resolve) => resolve(Linking.openURL(url))).then(() => true),
  );
  if (opened) return true;
  const openedInApp = await bestEffort(
    "open link in browser",
    import("expo-web-browser").then((browser) => browser.openBrowserAsync(url)).then(() => true),
  );
  return openedInApp === true;
}

/**
 * Opens a model provider's web page. Android hands provider links to the provider's own app
 * (chatgpt.com opens the ChatGPT app), which has neither the web security settings nor the
 * device-code page, so they open in a browser tab there.
 */
export async function openProviderPage(url: string): Promise<void> {
  if (Platform.OS === "android") {
    const browser = await import("expo-web-browser");
    await browser.openBrowserAsync(url);
    return;
  }
  await Linking.openURL(url);
}

/** Opens the system mail composer for a fixed support address. Returns false if unavailable. */
export async function openMailto(address: string): Promise<boolean> {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) return false;
  const opened = await bestEffort(
    "open mail composer",
    new Promise((resolve) => resolve(Linking.openURL(`mailto:${address}`))).then(() => true),
  );
  return opened === true;
}
