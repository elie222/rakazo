import { t } from "@lingui/core/macro";
import {
  ANDROID_APK_URL,
  ANDROID_APP_STORE_URL,
  buildIdAt,
  CLIENT_BUILD_HEADER,
  formatClientBuild,
  IOS_APP_STORE_URL,
  MOBILE_APP_HEADER,
} from "@rakazo/contracts";
import { requestDeadline, withAbort } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { requireOptionalNativeModule } from "expo-modules-core";
import * as Updates from "expo-updates";
import type { AppStateStatus } from "react-native";
import { Alert, AppState, Linking, Platform } from "react-native";
import { configureClientBuild } from "./api";

/** Foreground returns closer together than this reuse the last update check. */
export const FOREGROUND_UPDATE_CHECK_MS = 15 * 60_000;

/** Maximum time an update check/fetch may block error recovery or a required store fallback. */
const UPDATE_CHECK_TIMEOUT_MS = 5_000;

type DownloadOutcome = "update" | "rollback" | "none";

let downloading: Promise<DownloadOutcome> | null = null;
let reloading: Promise<boolean> | null = null;

/**
 * The running JavaScript bundle's build: when its update (embedded or downloaded) was created.
 * Null where expo-updates is off (development, Expo Go), which leaves the handshake off.
 */
export function mobileClientBuild(): string | null {
  try {
    if (!Updates.isEnabled) return null;
    const created = Updates.createdAt;
    return created instanceof Date && !Number.isNaN(created.getTime()) ? buildIdAt(created) : null;
  } catch {
    return null;
  }
}

export function clientBuildHeaders(appVersion?: string): Record<string, string> {
  const build = mobileClientBuild();
  return {
    ...(build && { [CLIENT_BUILD_HEADER]: formatClientBuild("mobile", build) }),
    [MOBILE_APP_HEADER]: appVersion ? `${Platform.OS}/${appVersion}` : Platform.OS,
  };
}

/** Download a newer update or rollback; expo-updates runs it on the next launch unless reloaded. */
function downloadUpdate(): Promise<DownloadOutcome> {
  if (!Updates.isEnabled) return Promise.resolve("none");
  if (downloading) return downloading;
  const run = (async (): Promise<DownloadOutcome> => {
    const check = await Updates.checkForUpdateAsync();
    if (!check.isAvailable && !check.isRollBackToEmbedded) return "none";
    const fetched = await Updates.fetchUpdateAsync();
    if (fetched.isNew) return "update";
    if (fetched.isRollBackToEmbedded) return "rollback";
    return "none";
  })().finally(() => {
    if (downloading === run) downloading = null;
  });
  downloading = run;
  return run;
}

/** Bound how long an interactive caller waits without canceling or detaching the native check. */
async function waitForDownload(
  label: string,
  timeoutMs: number,
): Promise<DownloadOutcome | undefined> {
  const deadline = requestDeadline(timeoutMs, "Update check timed out.");
  try {
    return await bestEffort(label, withAbort(downloadUpdate(), deadline.signal));
  } finally {
    deadline.dispose();
  }
}

async function reloadBundle(): Promise<boolean> {
  if (!Updates.isEnabled) return false;
  if (reloading) return reloading;
  const run = bestEffort(
    "reload app",
    Updates.reloadAsync().then(() => true),
  ).then((reloaded) => reloaded === true);
  reloading = run;
  try {
    return await run;
  } finally {
    if (reloading === run) reloading = null;
  }
}

export function canReloadForRecovery(): boolean {
  return Updates.isEnabled;
}

/**
 * Check for and apply a newer OTA update or rollback when the app hits its root error boundary.
 * Only reloads when a different bundle was fetched, so a broken latest bundle cannot loop.
 */
export async function applyAvailableUpdate(
  shouldReload: () => boolean = () => true,
): Promise<boolean> {
  if (!Updates.isEnabled) return false;
  const outcome = await bestEffort("check for recovery update", downloadUpdate());
  if (!outcome || outcome === "none" || !shouldReload()) return false;
  return reloadBundle();
}

/**
 * Recover from a root render failure by fetching any newer OTA update (up to `timeoutMs`) and
 * reloading the JS runtime, matching a manual app restart. Returns false when expo-updates is
 * disabled or reload fails so the caller can fall back to re-rendering in place.
 */
export async function reloadAppForRecovery(timeoutMs = UPDATE_CHECK_TIMEOUT_MS): Promise<boolean> {
  if (!Updates.isEnabled) return false;
  await waitForDownload("check for recovery update", timeoutMs);
  return reloadBundle();
}

async function androidUpdateUrl(): Promise<string> {
  const native = requireOptionalNativeModule<{
    getInstallSource(): Promise<"play" | "apk" | null>;
  }>("RakazoInstallSource");
  const source = await bestEffort("read Android install source", native?.getInstallSource());
  if (source === "play") return ANDROID_APP_STORE_URL;
  if (source === "apk") return ANDROID_APK_URL;

  return new Promise((resolve) => {
    Alert.alert(
      t`Update required`,
      t`Choose where you installed Rakazo.`,
      [
        { text: t`Google Play`, onPress: () => resolve(ANDROID_APP_STORE_URL) },
        { text: t`GitHub APK`, onPress: () => resolve(ANDROID_APK_URL) },
      ],
      { cancelable: false },
    );
  });
}

/** Apply a newer over-the-air update now if one exists; otherwise send the user to the store. */
export async function applyRequiredUpdate(timeoutMs = UPDATE_CHECK_TIMEOUT_MS): Promise<void> {
  const outcome = await waitForDownload("check for required update", timeoutMs);
  if (outcome === "update" && (await reloadBundle())) return;
  const url =
    Platform.OS === "android"
      ? await androidUpdateUrl()
      : Platform.OS === "ios"
        ? IOS_APP_STORE_URL
        : ANDROID_APK_URL;
  await bestEffort("open required update", Linking.openURL(url));
}

let prompting = false;

/** The server refused this build. One alert at a time; it stays until the user updates. */
export function noteClientUpdateRequired(): void {
  if (prompting) return;
  prompting = true;
  Alert.alert(
    t`Update required`,
    undefined,
    [
      {
        text: t`Update`,
        onPress: () => {
          void applyRequiredUpdate().finally(() => {
            prompting = false;
          });
        },
      },
    ],
    { cancelable: false },
  );
}

/** Name this build on every API request, and prompt for an update when the server refuses it. */
export function installClientUpdates(appVersion: string | undefined): void {
  const headers = clientBuildHeaders(appVersion);
  configureClientBuild({ headers: () => headers, onUpdateRequired: noteClientUpdateRequired });
}

/**
 * expo-updates checks only at launch. Check again when the app returns to the foreground, and
 * download what it finds so the next launch runs it; nothing reloads under the user.
 */
export function watchForegroundUpdates(now: () => number = Date.now): () => void {
  if (!Updates.isEnabled) return () => {};
  let lastCheck = now();
  let wasBackground = false;
  const subscription = AppState.addEventListener("change", (state: AppStateStatus) => {
    if (state === "background") wasBackground = true;
    if (state !== "active" || !wasBackground) return;
    wasBackground = false;
    if (now() - lastCheck < FOREGROUND_UPDATE_CHECK_MS) return;
    lastCheck = now();
    void downloadUpdate().catch(() => undefined);
  });
  return () => subscription.remove();
}
