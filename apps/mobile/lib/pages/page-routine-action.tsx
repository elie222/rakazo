import { useLingui } from "@lingui/react/macro";
import { usePageRoutineConfirmation } from "@rakazo/chat-ui/hooks";
import { useEffect } from "react";
import { Alert } from "react-native";
import { rpc } from "../api/api";

export function usePageRoutineAction() {
  const { t } = useLingui();
  const { prepare, offer } = usePageRoutineConfirmation({
    preview: (input, signal) => rpc("pages/routineAction", input, { signal }),
    run: (input, signal) => rpc("routines/runFromPage", input, { signal }),
    onStarted: () => Alert.alert(t`Routine started`),
    onError: (_, phase) =>
      Alert.alert(phase === "preview" ? t`Could not open this routine` : t`Could not run routine`),
  });
  // A yes or no question is a native alert. A tap outside it on Android cancels, like Cancel.
  useEffect(() => {
    if (!offer) return;
    Alert.alert(
      offer.retry ? t`Couldn’t confirm the routine started` : t`Run this routine?`,
      offer.name,
      [
        { text: t`Cancel`, style: "cancel", onPress: offer.cancel },
        { text: offer.retry ? t`Try again` : t`Run now`, onPress: offer.run },
      ],
      { cancelable: true, onDismiss: offer.cancel },
    );
  }, [offer, t]);
  return { prepare };
}
