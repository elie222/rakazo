import { useLingui } from "@lingui/react/macro";
import * as Clipboard from "expo-clipboard";
import { useCallback, useContext } from "react";
import { Alert, Linking, Platform } from "react-native";
import { ComposerOfferContext } from "../composer/composer-offer";
import { useDateLocale } from "../i18n/i18n";
import { useResolvedAppearance } from "../native/native";
import { useThreadReadOnly } from "../thread/thread-read-only";
import { contactLinkMenu } from "./contact-link-actions";
import { presentMessageActionSheet } from "./message-action-sheet";

/** Opens the menu for a phone number, email address or date in a bot's message. */
export function useContactLinkMenu(oneBot: boolean) {
  const { t } = useLingui();
  const locale = useDateLocale();
  const colorScheme = useResolvedAppearance();
  const offerText = useContext(ComposerOfferContext);
  const readOnly = useThreadReadOnly();
  const offer = oneBot && !readOnly ? offerText : null;
  return useCallback(
    (url: string) => {
      const failed = () => Alert.alert(t`Could not complete action`, t`Try again.`);
      const menu = contactLinkMenu(url, {
        os: Platform.OS,
        locale,
        openURL: (target) => Linking.openURL(target),
        copy: (text) => Clipboard.setStringAsync(text),
        createEvent: async (event) =>
          (await import("expo-calendar/legacy")).createEventInCalendarAsync(event),
        offer,
        failed,
      });
      if (!menu) return failed();
      presentMessageActionSheet({ ...menu, cancel: t`Cancel`, more: t`More`, colorScheme });
    },
    [t, locale, colorScheme, offer],
  );
}
