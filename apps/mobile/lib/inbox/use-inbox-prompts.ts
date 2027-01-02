import { bestEffort } from "@rakazo/logging/best-effort";
import { useFocusEffect } from "expo-router";
import { useCallback } from "react";
import { offerPasskeyOnce } from "../auth/passkey";
import { isPaywallShown } from "../billing/billing";
import { offerSelfHostedSupportOnce, selfHosted } from "../billing/self-hosted-support";
import { askForReviewIfDue } from "../platform/store-review";

/** Runs one-time passkey, support, and rating prompts only while the inbox is visible and ready. */
export function useInboxPrompts(
  visible: boolean,
  userId: string | undefined,
  supportPromptEnabled: boolean | undefined,
) {
  const offerSupport = selfHosted() ? supportPromptEnabled : false;
  useFocusEffect(
    useCallback(() => {
      // A self-hosted server's answer comes first, so two prompts never open on top of each other.
      if (!visible || !userId || offerSupport === undefined || isPaywallShown()) return;
      let active = true;
      void bestEffort(
        "inbox prompts",
        (async () => {
          const ready = () => active && !isPaywallShown();
          if (await offerPasskeyOnce(userId, ready)) return;
          if (offerSupport && (await offerSelfHostedSupportOnce(ready))) return;
          await askForReviewIfDue(ready);
        })(),
      );
      return () => {
        active = false;
      };
    }, [visible, userId, offerSupport]),
  );
}
