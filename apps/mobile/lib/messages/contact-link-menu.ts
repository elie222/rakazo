import { useLingui } from "@lingui/react/macro";
import * as Clipboard from "expo-clipboard";
import { useContext, useMemo } from "react";
import { Alert, Linking, Platform } from "react-native";
import { ComposerOfferContext } from "../composer/composer-offer";
import { useDateLocale } from "../i18n/i18n";
import { useResolvedAppearance } from "../native/native";
import { iosAtLeast } from "../native/native-controls";
import { useThreadReadOnly } from "../thread/thread-read-only";
import { contactLinkMenu, openEventEditor } from "./contact-link-actions";
import { presentMessageActionSheet } from "./message-action-sheet";

/** The menus for phone numbers, emails, street addresses and dates in a bot's message. */
export function useContactLinkMenu(oneBot: boolean) {
  const { t } = useLingui();
  const locale = useDateLocale();
  const colorScheme = useResolvedAppearance();
  const offerText = useContext(ComposerOfferContext);
  const readOnly = useThreadReadOnly();
  const offer = oneBot && !readOnly ? offerText : null;
  return useMemo(() => {
    const failed = () => Alert.alert(t`Could not complete action`, t`Try again.`);
    const menu = (url: string) =>
      contactLinkMenu(url, {
        os: Platform.OS,
        locale,
        openURL: (target) => Linking.openURL(target),
        copy: (text) => Clipboard.setStringAsync(text),
        createEvent: async (event) =>
          openEventEditor(
            event,
            await import("expo-calendar/legacy"),
            // From iOS 17 on, and on Android, the editor needs no calendar access.
            Platform.OS === "ios" && !iosAtLeast(17),
            () =>
              Alert.alert(
                t`Calendar access is off`,
                t`Allow calendar access for this app in Settings, then try again.`,
              ),
          ),
        offer,
        failed,
      });
    const open = (url: string) => {
      const { title, actions } = menu(url);
      if (actions.length > 1)
        presentMessageActionSheet({
          title,
          actions,
          cancel: t`Cancel`,
          more: t`More`,
          colorScheme,
        });
      else (actions[0]?.onPress ?? failed)();
    };
    return { menu, open };
  }, [t, locale, colorScheme, offer]);
}
