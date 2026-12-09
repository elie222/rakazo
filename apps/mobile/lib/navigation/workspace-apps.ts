import { msg } from "@lingui/core/macro";
import type { WorkspaceAppId } from "@rakazo/contracts";
import type { ComponentProps } from "react";
import type { NativeSymbol } from "../../components/native/native-symbol";

type WorkspaceAppMeta = {
  readonly label: ReturnType<typeof msg>;
  readonly ios: "envelope" | "calendar" | "rectangle.split.3x1" | "tablecells";
  readonly android: ComponentProps<typeof NativeSymbol>["android"];
};

/** Display labels and platform icons for workspace lab apps on mobile. */
export const WORKSPACE_APP_META: Record<WorkspaceAppId, WorkspaceAppMeta> = {
  mail: { label: msg`Mail`, ios: "envelope", android: "mail-outline" },
  calendar: { label: msg`Calendar`, ios: "calendar", android: "calendar-outline" },
  board: { label: msg`Board`, ios: "rectangle.split.3x1", android: "albums-outline" },
  collections: { label: msg`CRM`, ios: "tablecells", android: "grid-outline" },
};
