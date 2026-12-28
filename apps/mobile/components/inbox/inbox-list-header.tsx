import { useLingui } from "@lingui/react/macro";
import type { ComponentProps } from "react";
import { Pressable, Text } from "react-native";
import { useThemedStyles } from "../../lib/native/native";
import { AnnouncementsRow } from "./announcements-row";
import { ActivitySection } from "./inbox-activity";
import { createInboxStyles } from "./inbox-styles";
import { OnboardingChecklist } from "./onboarding-checklist";
import { InboxOrganizationFilter } from "./organization-menu";
import { PinnedPagesSection } from "./pinned-pages-section";

type InboxListHeaderProps = {
  filter?: ComponentProps<typeof InboxOrganizationFilter>;
  inlineError: string | null;
  spaceRecoveryId: string | null;
  spaceBusy: boolean;
  onRetrySpace: (spaceId: string) => void;
  showPins: boolean;
  onboarding?: ComponentProps<typeof OnboardingChecklist>;
  activity?: ComponentProps<typeof ActivitySection>;
};

export function InboxListHeader({
  filter,
  inlineError,
  spaceRecoveryId,
  spaceBusy,
  onRetrySpace,
  showPins,
  onboarding,
  activity,
}: InboxListHeaderProps) {
  const { t } = useLingui();
  const styles = useThemedStyles(createInboxStyles);
  return (
    <>
      {filter ? <InboxOrganizationFilter {...filter} /> : null}
      {inlineError ? <Text style={styles.error}>{inlineError}</Text> : null}
      {spaceRecoveryId ? (
        <Pressable
          accessibilityRole="button"
          disabled={spaceBusy}
          onPress={() => onRetrySpace(spaceRecoveryId)}
          style={styles.recoveryAction}
        >
          <Text style={styles.spaceTitle}>{t`Try again.`}</Text>
        </Pressable>
      ) : null}
      <AnnouncementsRow />
      {showPins ? <PinnedPagesSection enabled /> : null}
      {onboarding ? <OnboardingChecklist {...onboarding} /> : null}
      {activity ? <ActivitySection {...activity} /> : null}
    </>
  );
}
