import { useLingui } from "@lingui/react/macro";
import { useNativeLinkConfirm } from "@rakazo/chat-ui/native";
import type { DiningBlock, DiningSlot, DiningVenue } from "@rakazo/contracts";
import { bookTableText, diningDay, diningSlotLabel } from "@rakazo/i18n/dining";
import { fontWeight, typeScale } from "@rakazo/ui-tokens";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { offerComposerText } from "../../lib/composer/composer-offer";
import { useMobileTokens } from "../../lib/native/native";
import { useThreadReadOnly } from "../../lib/thread/thread-read-only";
import { NativeActionButton } from "../native/native-action-button";

type Target = { botId: string } | { groupId: string };
const chatKey = (target: Target) => ("botId" in target ? target.botId : target.groupId);

function VenueRow({
  venue,
  block,
  target,
  readOnly,
}: {
  venue: DiningVenue;
  block: DiningBlock;
  target: Target;
  readOnly: boolean;
}) {
  const { t, i18n } = useLingui();
  const tokens = useMobileTokens();
  const open = useNativeLinkConfirm();
  const number = new Intl.NumberFormat(i18n.locale, { maximumFractionDigits: 1 });
  const detail = [
    venue.rating === undefined ? "" : `★ ${number.format(venue.rating)}`,
    venue.reviews === undefined ? "" : `(${number.format(venue.reviews)})`,
    venue.price ? "$".repeat(venue.price) : "",
    ...venue.categories,
  ].filter(Boolean);
  const url = venue.url;
  return (
    <View style={styles.row}>
      <Text numberOfLines={1} style={[styles.title, { color: tokens.foreground }]}>
        {venue.name}
      </Text>
      {detail.length > 0 && (
        <Text numberOfLines={1} style={[styles.detail, { color: tokens.mutedForeground }]}>
          {detail.join(" ")}
        </Text>
      )}
      {venue.address ? (
        <Text numberOfLines={1} style={[styles.detail, { color: tokens.mutedForeground }]}>
          {venue.address}
        </Text>
      ) : null}
      {venue.slots.length > 0 && !readOnly ? (
        <View style={styles.slots}>
          {venue.slots.map((slot: DiningSlot) => (
            <NativeActionButton
              key={`${slot.date}|${slot.time}`}
              label={diningSlotLabel(slot, block.date, i18n.locale)}
              prominence="secondary"
              size="compact"
              // The request waits in the composer for the person to send it.
              onPress={() =>
                offerComposerText(
                  chatKey(target),
                  bookTableText(
                    { venue: venue.name, partySize: block.partySize, slot },
                    i18n.locale,
                  ),
                )
              }
            />
          ))}
        </View>
      ) : venue.slots.length === 0 ? (
        <Text
          style={[styles.detail, { color: tokens.mutedForeground }]}
        >{t`No open times seen`}</Text>
      ) : null}
      {url && (
        <Pressable accessibilityRole="link" onPress={() => open(url)}>
          <Text style={[styles.link, { color: tokens.foreground }]}>{t`Open page`}</Text>
        </Pressable>
      )}
    </View>
  );
}

/** Restaurants the bot found, with the open times it saw as buttons that offer a booking request. */
export function DiningBlockView({ block, target }: { block: DiningBlock; target: Target }) {
  const { t, i18n } = useLingui();
  const tokens = useMobileTokens();
  const readOnly = useThreadReadOnly();
  const day = diningDay(block.date, i18n.locale);
  return (
    <View style={[styles.card, { backgroundColor: tokens.card, borderColor: tokens.border }]}>
      <Text style={[styles.detail, { color: tokens.mutedForeground }]}>
        {t`Table for ${block.partySize}, ${day}`}
      </Text>
      {block.venues.map((venue, index) => (
        <VenueRow
          key={`${index}-${venue.name}`}
          venue={venue}
          block={block}
          target={target}
          readOnly={readOnly}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: 24, borderWidth: StyleSheet.hairlineWidth, padding: 16, gap: 12 },
  row: { gap: 4 },
  title: { ...typeScale.cardTitle, fontWeight: fontWeight.semibold },
  detail: typeScale.secondary,
  slots: { flexDirection: "row", flexWrap: "wrap", gap: 8, paddingTop: 4 },
  link: { ...typeScale.secondary, textDecorationLine: "underline" },
});
