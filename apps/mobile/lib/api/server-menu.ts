import type { MenuAction } from "@expo/ui/community/menu";
import { displaySavedServer, usesCustomApiBase } from "./endpoint";
import type { SavedServer } from "./saved-servers";

export const SERVER_ACTION_PREFIX = "server:";
export const ADD_SERVER = "add-server";

/** The current server first, then the other saved servers in their saved order. */
export function serverMenuEntries(
  current: string,
  saved: readonly SavedServer[],
  currentHeaders: Record<string, string> = {},
): SavedServer[] {
  const known = saved.find((entry) => entry.apiBase === current);
  return [
    known ?? { apiBase: current, headers: currentHeaders },
    ...saved.filter((entry) => entry.apiBase !== current),
  ];
}

/**
 * Whether the inbox title names the server: once the app points at a self-hosted server or knows
 * more than one. Someone on the default server alone keeps the organization title.
 */
export function showsServerTitle(current: string, entries: readonly SavedServer[]): boolean {
  return usesCustomApiBase(current) || entries.length > 1;
}

/** The servers, the current one checked, then the organization rows when there are any, then Add server. */
export function serverMenuActions(
  current: string,
  entries: readonly SavedServer[],
  organizationActions: MenuAction[],
  addTitle: string,
): MenuAction[] {
  return [
    {
      id: "servers",
      title: "",
      displayInline: true,
      subactions: entries.map((entry) => ({
        id: `${SERVER_ACTION_PREFIX}${entry.apiBase}`,
        title: displaySavedServer(entry.apiBase),
        state: entry.apiBase === current ? "on" : "off",
      })),
    },
    ...(organizationActions.length > 0
      ? [{ id: "organizations", title: "", displayInline: true, subactions: organizationActions }]
      : []),
    { id: ADD_SERVER, title: addTitle, image: "plus" },
  ];
}
