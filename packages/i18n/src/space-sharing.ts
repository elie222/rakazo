import { t } from "@lingui/core/macro";

export function spaceSharingConfirmation(
  enabled: boolean,
  spaceName: string,
  organizationName: string,
) {
  return enabled
    ? {
        title: t`Share ${spaceName} with ${organizationName}?`,
        description: t`Active organization members and future joiners, except guests, will get access to all shared content in this Space, including existing chats and the team computer. Use a dedicated Space. Private chats stay private.`,
        confirmLabel: t`Share Space`,
      }
    : {
        title: t`Stop adding new members to ${spaceName}?`,
        description: t`Everyone already in this Space keeps access. Remove people individually to revoke access.`,
        confirmLabel: t`Stop adding`,
      };
}
