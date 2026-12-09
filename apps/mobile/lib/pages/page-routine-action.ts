import { useLingui } from "@lingui/react/macro";
import type { PageRoutineAction } from "@rakazo/contracts";
import { newClientId } from "@rakazo/core";
import { useRef } from "react";
import { Alert } from "react-native";
import { rpc } from "../api/api";

export function usePageRoutineAction() {
  const { t } = useLingui();
  const pending = useRef<AbortSignal | null>(null);
  return async ({ routineId, ...page }: PageRoutineAction, signal: AbortSignal) => {
    if (signal.aborted || pending.current === signal) return;
    pending.current = signal;
    const release = () => {
      if (pending.current === signal) pending.current = null;
    };
    try {
      const { name, updatedAt } = await rpc(
        "pages/routineAction",
        { ...page, routineId },
        { signal },
      );
      if (signal.aborted) {
        release();
        return;
      }
      const clientNonce = newClientId();
      Alert.alert(
        t`Run this routine?`,
        name,
        [
          { text: t`Cancel`, style: "cancel", onPress: release },
          {
            text: t`Run now`,
            onPress: () => {
              if (signal.aborted || pending.current !== signal) return;
              void rpc(
                "routines/runFromPage",
                { routineId, clientNonce, ...page, updatedAt },
                { signal },
              )
                .then(() => {
                  if (!signal.aborted) Alert.alert(t`Routine started`);
                })
                .catch(() => {
                  if (!signal.aborted) Alert.alert(t`Could not run routine`);
                })
                .finally(release);
            },
          },
        ],
        { cancelable: false },
      );
    } catch {
      release();
      if (!signal.aborted) Alert.alert(t`Could not open this routine`);
    }
  };
}
