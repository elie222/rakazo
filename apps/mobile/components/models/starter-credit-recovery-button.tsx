import { useLingui } from "@lingui/react/macro";
import { useStarterCreditRecovery } from "@rakazo/chat-ui/hooks";
import { useRouter } from "expo-router";
import { analyticsClient, reportStarterCreditRecovery } from "../../lib/native/analytics-surface";
import { NativeActionButton } from "../native/native-action-button";

export function StarterCreditRecoveryButton() {
  const { t } = useLingui();
  const router = useRouter();
  const clicked = useStarterCreditRecovery(analyticsClient().surface, reportStarterCreditRecovery);
  return (
    <NativeActionButton
      label={t`Try with Rakazo credits`}
      prominence="plain"
      onPress={() => {
        clicked();
        router.dismissTo("/");
      }}
    />
  );
}
