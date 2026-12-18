import { t } from "@lingui/core/macro";
import type { WorkspaceAppId } from "@rakazo/contracts";

/** Shared display label for a workspace lab app across web and mobile. */
export function workspaceAppLabel(id: WorkspaceAppId): string {
  switch (id) {
    case "mail":
      return t`Mail`;
    case "calendar":
      return t`Calendar`;
    case "board":
      return t`Tasks`;
    case "collections":
      return t`CRM`;
    case "projects":
      return t`Projects`;
  }
}
