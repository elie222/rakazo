import type { MenuAction } from "@expo/ui/community/menu";
import { defaultApiBase, displaySavedServer, usesCustomApiBase } from "./endpoint";
import type { SavedServer } from "./saved-servers";

export const SERVER_ACTION_PREFIX = "server:";
export const ADD_SERVER = "add-server";

const defaultServer: SavedServer = { apiBase: defaultApiBase(), headers: {} };

export function serverMenuTarget(apiBase: string, saved: readonly SavedServer[]) {
  return apiBase === defaultServer.apiBase
    ? defaultServer
    : saved.find((entry) => entry.apiBase === apiBase);
}

export function serverMenuEntries(
  current: string,
  saved: readonly SavedServer[],
  currentHeaders: Record<string, string> = {},
): SavedServer[] {
  const known = saved.find((entry) => entry.apiBase === current);
  return [
    known ?? { apiBase: current, headers: currentHeaders },
    ...saved.filter(
      (entry) => entry.apiBase !== current && entry.apiBase !== defaultServer.apiBase,
    ),
    ...(current === defaultServer.apiBase ? [] : [defaultServer]),
  ];
}

export function showsServerTitle(current: string, entries: readonly SavedServer[]): boolean {
  return usesCustomApiBase(current) || entries.some((entry) => entry.apiBase !== current);
}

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
