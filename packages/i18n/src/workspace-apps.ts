import { t } from "@lingui/core/macro";
import type { DashboardCardKind, WorkspaceAppId } from "@rakazo/contracts";

/** Shared display label for a workspace lab app across web and mobile. */
export function workspaceAppLabel(id: WorkspaceAppId): string {
  switch (id) {
    case "dashboard":
      return t`Dashboard`;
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
    dashboard: {
      title: workspaceAppLabel("dashboard"),
      description: t`Review and answer pending approval cards across your bots in one place`,
    },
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

export function dashboardTriggerLabel(trigger: string | null): string {
  switch (trigger) {
    case "routine":
      return t`Routine`;
    case "webhook":
      return t`Webhook`;
    case "bot_message":
      return t`Bot message`;
    case "follow_up":
      return t`Follow-up`;
    case "tickets":
      return t`Ticket`;
    default:
      return t`Chat`;
  }
}

export function dashboardKindLabel(kind: DashboardCardKind): string {
  switch (kind) {
    case "ask":
      return t`Approval`;
    case "choice":
      return t`Choice`;
    case "mcp_approval":
      return t`Server`;
    case "app_connect":
      return t`App connection`;
    case "tool_question":
      return t`Question`;
  }
}
