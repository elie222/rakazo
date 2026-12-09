import { useLingui } from "@lingui/react/macro";
import { usePageRoutineConfirmation } from "@rakazo/chat-ui/hooks";
import { Alert, Text } from "react-native";
import { FormModalSheet } from "../../components/native/form-modal-sheet";
import { rpc } from "../api/api";
import { useMobileTokens } from "../native/native";

export function usePageRoutineAction() {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const { prepare, offer } = usePageRoutineConfirmation({
    preview: (input, signal) => rpc("pages/routineAction", input, { signal }),
    run: (input, signal) => rpc("routines/runFromPage", input, { signal }),
    onStarted: () => Alert.alert(t`Routine started`),
    onError: (_, phase) =>
      Alert.alert(phase === "preview" ? t`Could not open this routine` : t`Could not run routine`),
  });
  return {
    prepare,
    dialog: offer ? (
      <FormModalSheet
        visible
        title={t`Run this routine?`}
        confirmLabel={t`Run now`}
        canConfirm
        onClose={offer.cancel}
        onConfirm={offer.run}
      >
        <Text style={{ color: tokens.foreground }}>{offer.name}</Text>
      </FormModalSheet>
    ) : null,
  };
}
