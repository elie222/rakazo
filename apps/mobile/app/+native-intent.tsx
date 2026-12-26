import {
  MOBILE_MCP_OAUTH_CALLBACK_URL,
  MOBILE_MEETING_CALENDAR_CALLBACK_URL,
} from "@rakazo/contracts";
import { receiveIncomingShare } from "../lib/composer/incoming-share";
import { isPendingSystemAuthCallback } from "../lib/platform/browser-auth";
import { closeSettingsSheet, isSettingsLink, linkScreen } from "../lib/settings/settings-sheet";

const browserCallbacks = new Set(
  [MOBILE_MCP_OAUTH_CALLBACK_URL, MOBILE_MEETING_CALENDAR_CALLBACK_URL].map(linkScreen),
);

/** A link to a screen outside settings closes the settings sheet first, so the screen opens on
 * the root stack instead of over the sheet. Settings links open inside the sheet. Something
 * shared from another app (expo-sharing opens `rakazo://expo-sharing`) opens the share target screen. */
export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }): string {
  const screen = linkScreen(path);
  const isShare = screen === "expo-sharing";
  receiveIncomingShare(isShare, initial);
  // An active browser auth flow already consumes this callback; stay on the current screen.
  if (browserCallbacks.has(screen) || isPendingSystemAuthCallback(path)) return "";
  if (!isSettingsLink(path)) closeSettingsSheet();
  return isShare ? "/share" : systemLink(path, screen);
}

let widgetOpen = 0;

function systemLink(path: string, screen: string): string {
  const queryStart = path.indexOf("?");
  const hashStart = path.indexOf("#");
  if (queryStart < 0 || (hashStart >= 0 && hashStart < queryStart)) return path;

  const query = new URLSearchParams(
    path.slice(queryStart + 1, hashStart < 0 ? undefined : hashStart),
  );
  const widget = (screen === "thread" || screen === "page") && query.get("widget") === "1";
  if (!widget && !query.has("fromSettings")) return path;
  // Expo Router can reuse the focused screen for another tap on the same tile.
  if (widget) query.set("widgetOpen", String(++widgetOpen));
  // The Settings return marker belongs to navigation inside this app.
  query.delete("fromSettings");

  const search = query.toString();
  const hash = hashStart < 0 ? "" : path.slice(hashStart);
  return `${path.slice(0, queryStart)}${search ? `?${search}` : ""}${hash}`;
}
