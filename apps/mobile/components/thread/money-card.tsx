import { useLingui } from "@lingui/react/macro";
import type { MoneyBlock, MoneyCategoryIcon, MoneySpending } from "@rakazo/contracts";
import type { MoneyCategoryRow, MoneyRow } from "@rakazo/core";
import { moneyList, moneySpending } from "@rakazo/core";
import { chartStyle, fontWeight, typeScale } from "@rakazo/ui-tokens";
import type { ComponentProps, ReactNode } from "react";
import { useState } from "react";
import { I18nManager, Pressable, StyleSheet, Text, View } from "react-native";
import Svg, { Circle } from "react-native-svg";
import { useDateLocale } from "../../lib/i18n/i18n";
import { useMobileTokens } from "../../lib/native/native";
import { ThreadCard } from "../cards/ThreadCard";
import { FormModalSheet } from "../native/form-modal-sheet";
import { GlassIconButton } from "../native/glass-icon-button";
import { NativeActionButton } from "../native/native-action-button";
import { NativeSymbol } from "../native/native-symbol";
import { SheetBarClose } from "../native/sheet-bar";
import type { MessageActionProps } from "./message-bubble";

const CARD_ROWS = 5;
// The fifth chart colour is red, which would read as a warning on the smaller categories.
const PART_COLORS = chartStyle.series.slice(0, 4);

const ICONS: Record<
  MoneyCategoryIcon,
  Pick<ComponentProps<typeof NativeSymbol>, "ios" | "android">
> = {
  home: { ios: "house", android: "home-outline" },
  food: { ios: "fork.knife", android: "restaurant-outline" },
  shopping: { ios: "bag", android: "bag-outline" },
  entertainment: { ios: "film", android: "film-outline" },
  transport: { ios: "car", android: "car-outline" },
  travel: { ios: "airplane", android: "airplane-outline" },
  personal: { ios: "person", android: "person-outline" },
  health: { ios: "cross.case", android: "medkit-outline" },
  other: { ios: "tag", android: "pricetag-outline" },
};

/** A spending, balances or transactions card, with everything it holds behind Show more. */
export function MoneyCard({
  block: { card, currency },
  actionProps,
}: {
  block: MoneyBlock;
  actionProps: MessageActionProps;
}) {
  const { t } = useLingui();
  const locale = useDateLocale();
  const tokens = useMobileTokens();
  const [open, setOpen] = useState(false);
  const title =
    card.type === "spending"
      ? t`Spending`
      : card.type === "balances"
        ? t`Balances`
        : t`Transactions`;
  const heading = [styles.heading, { color: tokens.foreground }];
  const total = [styles.total, { color: tokens.foreground }];
  const muted = [styles.detail, { color: tokens.mutedForeground }];
  const subtitle = card.type === "balances" ? undefined : card.subtitle;

  let summary: ReactNode;
  let details: ReactNode;
  let hasMore = true;
  if (card.type === "spending") {
    const newest = moneySpending(card, currency, locale);
    summary = (
      <>
        <View style={[styles.row, styles.header]}>
          <View style={styles.shrink}>
            <Text style={heading}>{title}</Text>
            {subtitle && <Text style={muted}>{subtitle}</Text>}
            <Text style={total}>{newest.total}</Text>
            <Text style={muted}>{newest.label}</Text>
          </View>
          <Ring rows={newest.cardRows} size={84} />
        </View>
        <Rows rows={newest.cardRows} />
        <Pending amount={newest.pending} />
      </>
    );
    details = <SpendingDetails card={card} currency={currency} locale={locale} />;
  } else {
    const list = moneyList(card, currency, locale);
    hasMore = list.rows.length > CARD_ROWS;
    summary = (
      <>
        <View>
          <Text style={heading}>{title}</Text>
          {list.total && <Text style={total}>{list.total}</Text>}
          {subtitle && <Text style={muted}>{subtitle}</Text>}
        </View>
        <Rows rows={list.rows.slice(0, CARD_ROWS)} />
      </>
    );
    details = (
      <>
        {list.total && <Text style={total}>{list.total}</Text>}
        <Rows rows={list.rows} />
      </>
    );
  }
  return (
    <>
      <ThreadCard surface="card" gap={12}>
        <Pressable {...actionProps} style={styles.summary}>
          {summary}
        </Pressable>
        {hasMore && (
          <NativeActionButton
            label={t`Show more`}
            prominence="secondary"
            fill
            onPress={() => setOpen(true)}
          />
        )}
      </ThreadCard>
      {open && (
        <FormModalSheet
          title={title}
          subtitle={subtitle}
          leading={<SheetBarClose label={t`Close`} onPress={() => setOpen(false)} />}
          onClose={() => setOpen(false)}
        >
          {details}
        </FormModalSheet>
      )}
    </>
  );
}

function SpendingDetails({
  card,
  currency,
  locale,
}: {
  card: MoneySpending;
  currency: string;
  locale: string;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const [back, setBack] = useState(0);
  const shown = moneySpending(card, currency, locale, back);
  const muted = [styles.detail, { color: tokens.mutedForeground }];
  const arrow = (label: string, enabled: boolean, by: number) =>
    card.periods.length > 1 && (
      <GlassIconButton
        accessibilityLabel={label}
        ios={by > 0 ? "chevron.backward" : "chevron.forward"}
        android={by > 0 !== I18nManager.isRTL ? "chevron-back" : "chevron-forward"}
        size={44}
        fallbackStyle={{ backgroundColor: tokens.muted }}
        disabled={!enabled}
        onPress={() => setBack(back + by)}
      />
    );
  return (
    <>
      <View style={styles.row}>
        {arrow(t`Earlier spending`, back < card.periods.length - 1, 1)}
        <View style={[styles.grow, styles.centered]}>
          <Text style={[styles.heading, { color: tokens.foreground }]}>{shown.label}</Text>
          {shown.range !== shown.label && <Text style={muted}>{shown.range}</Text>}
        </View>
        {arrow(t`Later spending`, back > 0, -1)}
      </View>
      <View style={styles.ring}>
        <Ring rows={shown.cardRows} size={220} />
        <View style={[StyleSheet.absoluteFill, styles.centered]}>
          <Text style={[styles.ringTotal, { color: tokens.foreground }]}>{shown.total}</Text>
          {shown.change && (
            <Text style={muted}>{t`${shown.change.percent} from ${shown.change.from}`}</Text>
          )}
        </View>
      </View>
      <View>
        <Text style={[styles.heading, { color: tokens.foreground }]}>{t`Categories`}</Text>
        <Rows rows={shown.rows} percents />
        <Pending amount={shown.pending} />
      </View>
      {shown.largest.length > 0 && (
        <View>
          <Text style={[styles.heading, { color: tokens.foreground }]}>
            {t`Largest transactions`}
          </Text>
          <Rows rows={shown.largest} />
        </View>
      )}
    </>
  );
}

/** Hidden from screen readers: the rows beside it say the same. */
function Ring({ rows, size }: { rows: readonly MoneyCategoryRow[]; size: number }) {
  const tokens = useMobileTokens();
  const drawn = rows.filter(({ length }) => length > 0).length;
  // This radius makes the ring 100 units around, the unit of its parts.
  const circle = { cx: 21, cy: 21, r: 15.9155, fill: "none", strokeWidth: 5 };
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Svg width={size} height={size} viewBox="2 2 38 38" style={styles.fromTop}>
        {rows.map(
          ({ start, length }, index) =>
            length > 0 && (
              <Circle
                key={index}
                {...circle}
                stroke={PART_COLORS[index] ?? tokens.mutedForeground}
                strokeDasharray={[drawn > 1 ? Math.max(length - 0.8, 0.2) : length, 100]}
                strokeDashoffset={-start}
              />
            ),
        )}
      </Svg>
    </View>
  );
}

function Rows({
  rows,
  percents = false,
}: {
  rows: ReadonlyArray<Partial<MoneyCategoryRow & MoneyRow>>;
  percents?: boolean;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const text = [styles.body, { color: tokens.foreground }];
  const muted = [styles.detail, { color: tokens.mutedForeground }];
  return (
    <View>
      {rows.map(({ name = t`Other`, detail, icon, amount, percent }, index) => (
        <View
          key={index}
          style={[
            styles.row,
            styles.line,
            index > 0 && [styles.rule, { borderColor: tokens.border }],
          ]}
        >
          {icon ? (
            <NativeSymbol {...ICONS[icon]} color={PART_COLORS[index] ?? tokens.mutedForeground} />
          ) : (
            <View
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              style={[styles.mark, { backgroundColor: tokens.secondary }]}
            >
              <Text style={[styles.body, { color: tokens.mutedForeground }]}>
                {Array.from(name)[0]?.toUpperCase()}
              </Text>
            </View>
          )}
          <View style={styles.shrink}>
            <Text style={text}>{name}</Text>
            {detail ? <Text style={muted}>{detail}</Text> : null}
          </View>
          {percents && percent && <Text style={muted}>{percent}</Text>}
          <Text style={[text, styles.amount]}>{amount}</Text>
        </View>
      ))}
    </View>
  );
}

function Pending({ amount }: { amount: string | undefined }) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  if (!amount) return null;
  return (
    <Text style={[styles.detail, { color: tokens.mutedForeground }]}>
      {t`${amount} pending, not in the total`}
    </Text>
  );
}

const styles = StyleSheet.create({
  summary: { gap: 12 },
  heading: typeScale.cardTitle,
  total: { fontSize: 28, lineHeight: 34, fontVariant: ["tabular-nums"] },
  ringTotal: { ...typeScale.title, fontWeight: fontWeight.semibold, fontVariant: ["tabular-nums"] },
  body: { ...typeScale.body, fontVariant: ["tabular-nums"] },
  detail: typeScale.secondary,
  row: { flexDirection: "row", alignItems: "center", gap: 12 },
  header: { flexWrap: "wrap", justifyContent: "space-between" },
  line: { paddingVertical: 10 },
  rule: { borderTopWidth: StyleSheet.hairlineWidth },
  grow: { flex: 1, minWidth: 0 },
  shrink: { flexShrink: 1 },
  amount: { marginStart: "auto" },
  centered: { alignItems: "center", justifyContent: "center" },
  ring: { alignSelf: "center" },
  fromTop: { transform: [{ rotate: "-90deg" }] },
  mark: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
});
