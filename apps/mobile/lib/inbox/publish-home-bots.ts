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

export function publishHomeBots(navigation: MobileSpaceNavigation | null) {
  widgets?.setHomeBots?.(
    navigation && !sessionOnlyInMemory() ? JSON.stringify(homeBots(navigation)) : null,
  );
}
