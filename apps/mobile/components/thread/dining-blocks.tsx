import { useLingui } from "@lingui/react/macro";
import { useNativeLinkConfirm } from "@rakazo/chat-ui/native";
import type { DiningBlock } from "@rakazo/contracts";
import { productLinkHref } from "@rakazo/core";
import { bookTableText, diningHeading } from "@rakazo/i18n/dining";
import { fontWeight, typeScale } from "@rakazo/ui-tokens";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { offerComposerText } from "../../lib/composer/composer-offer";
import { useMobileTokens } from "../../lib/native/native";
import { useThreadReadOnly } from "../../lib/thread/thread-read-only";
import { NativeActionButton } from "../native/native-action-button";

export function DiningBlockView({
  block,
  target,
}: {
  block: DiningBlock;
  target: { botId: string } | { groupId: string };
}) {
  const { t, i18n } = useLingui();
  const tokens = useMobileTokens();
  const readOnly = useThreadReadOnly();
  const open = useNativeLinkConfirm();
  const chat = "botId" in target ? target.botId : target.groupId;
  return (
    <View style={[styles.card, { backgroundColor: tokens.card, borderColor: tokens.border }]}>
      <Text style={[styles.detail, { color: tokens.mutedForeground }]}>
        {diningHeading(block, i18n.locale)}
      </Text>
      {block.venues.map((venue, index) => {
        const href = productLinkHref(venue.url);
        return (
          <View key={index} style={styles.row}>
            <Text numberOfLines={1} style={[styles.title, { color: tokens.foreground }]}>
              {venue.name}
            </Text>
            <View style={styles.times}>
              {venue.times.map((time) => (
                <NativeActionButton
                  key={time}
                  label={time}
                  accessibilityLabel={t`Book ${time} at ${venue.name}`}
                  disabled={readOnly}
                  prominence="secondary"
                  size="compact"
                  onPress={() => offerComposerText(chat, bookTableText(block, venue, time))}
                />
              ))}
            </View>
            {href && (
              <Pressable accessibilityRole="link" onPress={() => open(href)}>
                <Text style={[styles.link, { color: tokens.foreground }]}>{t`Open page`}</Text>
              </Pressable>
            )}
          </View>
        );
      })}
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
