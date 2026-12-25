import { t } from "@lingui/core/macro";
import type { WorkspaceAppId } from "@rakazo/contracts";

/** Shared display label for a workspace lab app across web and mobile. */
export function workspaceAppLabel(id: WorkspaceAppId): string {
  switch (id) {
    case "mail":
      return t`Mail`;
    case "calendar":
      return t`Calendar`;
    case "collections":
      return t`Lists`;
  }
}

export function labCopy() {
  const copy: Record<WorkspaceAppId, { title: string; description: string }> = {
    mail: {
      title: workspaceAppLabel("mail"),
      description: t`Read, reply to, and approve your bots' email conversations`,
    },
    calendar: {
      title: workspaceAppLabel("calendar"),
      description: t`A unified calendar of dated records, routines, and meetings`,
    },
    collections: {
      title: workspaceAppLabel("collections"),
      description: t`Track contacts, deals, projects, and custom lists your bots keep up to date`,
    },
  };

  return copy;
}
