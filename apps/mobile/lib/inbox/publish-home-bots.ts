import { homeBots } from "@rakazo/core";
import { requireOptionalNativeModule } from "expo-modules-core";
import {
  captureApiRequestContext,
  currentApiBase,
  currentSpaceSelectionGeneration,
  rpc,
} from "../api/api";
import { selectSpace } from "../api/api-server";
import type { MobileSpaceNavigation } from "../api/mobile-types";
import { currentSessionGeneration, sessionOnlyInMemory } from "../api/session";

const widgets = requireOptionalNativeModule<{ setHomeBots?(json: string | null): void }>(
  "RakazoNotifications",
);

const inboxSpaces = new Set<string>();

export function publishHomeBots(navigation: MobileSpaceNavigation | null) {
  if (!widgets?.setHomeBots) return;
  inboxSpaces.clear();
  if (!navigation || sessionOnlyInMemory()) {
    widgets.setHomeBots(null);
    return;
  }
  for (const space of navigation.spaces) {
    if (space.inHomeOrganization) inboxSpaces.add(space.id);
  }
  widgets.setHomeBots(JSON.stringify(homeBots(navigation)));
}

export function invalidateHomeBotsForSpace(spaceId: string | null) {
  if (!spaceId || !inboxSpaces.has(spaceId)) publishHomeBots(null);
}

/** A cold widget tap can arrive before the inbox has loaded or after access was revoked. */
export async function selectWidgetSpace(spaceId: string, botId: string, signal: AbortSignal) {
  const selection = currentSpaceSelectionGeneration();
  const requestContext = await captureApiRequestContext();
  const navigation = await rpc("spaces/list", {}, { requestContext, signal });
  if (
    signal.aborted ||
    selection !== currentSpaceSelectionGeneration() ||
    requestContext.sessionGeneration !== currentSessionGeneration() ||
    requestContext.apiBase !== currentApiBase()
  )
    return false;
  publishHomeBots(navigation);
  const target = navigation.spaces.find((space) => space.id === spaceId);
  if (!target?.bots.some((bot) => bot.id === botId)) return false;
  return selectSpace(spaceId);
}
