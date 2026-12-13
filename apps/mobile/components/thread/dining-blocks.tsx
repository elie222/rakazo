import { useLingui } from "@lingui/react/macro";
import { useNativeLinkConfirm } from "@rakazo/chat-ui/native";
import type { DiningBlock } from "@rakazo/contracts";
import { diningCardView } from "@rakazo/i18n/dining";
import { fontWeight, typeScale } from "@rakazo/ui-tokens";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { MobileMessage } from "../../lib/api/mobile-types";
import { offerComposerText } from "../../lib/composer/composer-offer";
import { useMobileTokens } from "../../lib/native/native";
import { useThreadReadOnly } from "../../lib/thread/thread-read-only";
import { NativeActionButton } from "../native/native-action-button";

export function DiningBlockView({
  block,
  message,
  target,
  mention,
}: {
  block: DiningBlock;
  message: MobileMessage;
  target: { botId: string } | { groupId: string };
  mention: string | undefined;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const readOnly = useThreadReadOnly();
  const open = useNativeLinkConfirm();
  const chat = "botId" in target ? target.botId : target.groupId;
  const card = diningCardView(block, mention);
  if (!card) return null;
  return (
    <View style={[styles.card, { backgroundColor: tokens.card, borderColor: tokens.border }]}>
      <Text style={[styles.detail, { color: tokens.mutedForeground }]}>{card.heading}</Text>
      {card.venues.map((venue, index) => (
        <View key={index} style={styles.row}>
          <Text numberOfLines={1} style={[styles.title, { color: tokens.foreground }]}>
            {venue.name}
          </Text>
          {venue.place ? (
            <Text style={[styles.detail, { color: tokens.mutedForeground }]}>{venue.place}</Text>
          ) : null}
          <View style={styles.times}>
            {venue.slots.map(({ time, label, draft }) => (
              <NativeActionButton
                key={time}
                label={time}
                accessibilityLabel={label}
                disabled={readOnly || !draft}
                prominence="secondary"
                size="compact"
                onPress={() =>
                  draft &&
                  offerComposerText(chat, { text: draft, replaces: card.drafts, replyTo: message })
                }
              />
            ))}
          </View>
          {venue.href && (
            <Pressable accessibilityRole="link" onPress={() => venue.href && open(venue.href)}>
              <Text style={[styles.link, { color: tokens.foreground }]}>{t`Open page`}</Text>
            </Pressable>
          )}
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: 24, borderWidth: StyleSheet.hairlineWidth, padding: 16, gap: 12 },
  row: { gap: 4 },
  title: { ...typeScale.cardTitle, fontWeight: fontWeight.semibold },
  detail: typeScale.secondary,
  times: { flexDirection: "row", flexWrap: "wrap", gap: 8, paddingTop: 4 },
  link: { ...typeScale.secondary, textDecorationLine: "underline" },
});
