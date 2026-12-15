import { homeBots } from "@rakazo/core";
import { requireOptionalNativeModule } from "expo-modules-core";
import { Platform } from "react-native";
import type { MobileSpaceNavigation } from "../api/mobile-types";
import { sessionOnlyInMemory } from "../api/session";

const widgets =
  Platform.OS === "ios"
    ? requireOptionalNativeModule<{ setHomeBots?(json: string | null): void }>(
        "RakazoNotifications",
      )
    : null;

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
