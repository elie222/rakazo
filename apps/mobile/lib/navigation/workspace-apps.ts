import type { WorkspaceAppId } from "@rakazo/contracts";
import { workspaceAppLabel } from "@rakazo/i18n/workspace-apps";
import type { ComponentProps } from "react";
import type { NativeSymbol } from "../../components/native/native-symbol";

type WorkspaceAppMeta = {
  readonly label: () => string;
  readonly ios: "envelope" | "calendar" | "tablecells";
  readonly android: ComponentProps<typeof NativeSymbol>["android"];
};

/** Display labels and platform icons for workspace lab apps on mobile. */
export const WORKSPACE_APP_META: Record<WorkspaceAppId, WorkspaceAppMeta> = {
  mail: { label: () => workspaceAppLabel("mail"), ios: "envelope", android: "mail-outline" },
  calendar: {
    label: () => workspaceAppLabel("calendar"),
    ios: "calendar",
    android: "calendar-outline",
  },
  collections: {
    label: () => workspaceAppLabel("collections"),
    ios: "tablecells",
    android: "grid-outline",
  },
};
