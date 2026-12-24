import { useLingui } from "@lingui/react/macro";
import type { MoneyBlock, MoneyCategoryIcon } from "@rakazo/contracts";
import type { MoneyCategoryRow, MoneyRow } from "@rakazo/core";
import { moneyBalances, moneySpending, moneyTransactionRows } from "@rakazo/core";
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

  let summary: ReactNode;
  let details: ReactNode;
  if (card.type === "spending") {
    const newest = moneySpending(card, currency, locale);
    summary = (
      <>
        <View style={styles.row}>
          <View style={styles.grow}>
            <Text style={heading}>{title}</Text>
            <Text style={total}>{newest.total}</Text>
            <Text style={muted}>{newest.label}</Text>
          </View>
          <Ring rows={newest.cardRows} size={84} />
        </View>
        <CategoryRows rows={newest.cardRows} />
        <Pending amount={newest.pending} />
      </>
    );
    details = <SpendingDetails card={card} currency={currency} locale={locale} />;
  } else {
    const balances =
      card.type === "balances" ? moneyBalances(card.accounts, currency, locale) : undefined;
    const rows =
      card.type === "balances"
        ? balances!.rows
        : moneyTransactionRows(card.transactions, currency, locale);
    summary = (
      <>
        <View>
          <Text style={heading}>{title}</Text>
          {balances && <Text style={total}>{balances.total}</Text>}
          {card.type === "transactions" && <Text style={muted}>{card.subtitle}</Text>}
        </View>
        <MoneyRows rows={rows.slice(0, CARD_ROWS)} />
      </>
    );
    details = (
      <>
        {balances && <Text style={total}>{balances.total}</Text>}
        <MoneyRows rows={rows} />
      </>
    );
  }
  return (
    <>
      <ThreadCard surface="card" gap={12}>
        <Pressable {...actionProps} style={styles.summary}>
          {summary}
        </Pressable>
        <NativeActionButton
          label={t`Show more`}
          prominence="secondary"
          fill
          onPress={() => setOpen(true)}
        />
      </ThreadCard>
      {open && (
        <FormModalSheet
          title={title}
          subtitle={card.type === "transactions" ? card.subtitle : undefined}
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
  card: Extract<MoneyBlock["card"], { type: "spending" }>;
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
      <View style={styles.summary}>
        <CategoryRows rows={shown.rows} percents />
        <Pending amount={shown.pending} />
      </View>
      {shown.largest.length > 0 && (
        <View>
          <Text style={[styles.heading, { color: tokens.foreground }]}>
            {t`Largest transactions`}
          </Text>
          <MoneyRows rows={shown.largest} />
        </View>
      )}
    </>
  );
}

/** Hidden from screen readers: the rows beside it say the same. */
function Ring({ rows, size }: { rows: readonly MoneyCategoryRow[]; size: number }) {
  const tokens = useMobileTokens();
  const parts = rows.filter(({ length }) => length > 0);
  // This radius makes the ring 100 units around, the unit of its parts.
  const circle = { cx: 21, cy: 21, r: 15.9155, fill: "none", strokeWidth: 5 };
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Svg width={size} height={size} viewBox="2 2 38 38" style={styles.fromTop}>
        {parts.length === 0 && <Circle {...circle} stroke={tokens.muted} />}
        {parts.map(({ part, start, length }) => (
          <Circle
            key={part}
            {...circle}
            stroke={chartStyle.series[part] ?? tokens.mutedForeground}
            strokeDasharray={[parts.length > 1 ? Math.max(length - 0.8, 0.2) : length, 100]}
            strokeDashoffset={-start}
          />
        ))}
      </Svg>
    </View>
  );
}

function CategoryRows({
  rows,
  percents = false,
}: {
  rows: readonly MoneyCategoryRow[];
  percents?: boolean;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const text = [styles.body, { color: tokens.foreground }];
  return (
    <View>
      {rows.map(({ name, icon, amount, percent, part }, index) => (
        <View
          key={index}
          style={[
            styles.row,
            styles.line,
            index > 0 && [styles.rule, { borderColor: tokens.border }],
          ]}
        >
          <NativeSymbol
            {...ICONS[icon]}
            color={chartStyle.series[part] ?? tokens.mutedForeground}
          />
          <Text numberOfLines={1} style={[text, styles.shrink]}>
            {name ?? t`Other`}
          </Text>
          {percents && percent && (
            <Text style={[styles.detail, { color: tokens.mutedForeground }]}>{percent}</Text>
          )}
          <Text style={[text, styles.amount]}>{amount}</Text>
        </View>
      ))}
    </View>
  );
}

function MoneyRows({ rows }: { rows: readonly MoneyRow[] }) {
  const tokens = useMobileTokens();
  const text = [styles.body, { color: tokens.foreground }];
  return (
    <View>
      {rows.map(({ name, detail, amount }, index) => (
        <View
          key={index}
          style={[
            styles.row,
            styles.line,
            index > 0 && [styles.rule, { borderColor: tokens.border }],
          ]}
        >
          <View
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            style={[styles.mark, { backgroundColor: tokens.muted }]}
          >
            <Text style={[styles.body, { color: tokens.mutedForeground }]}>
              {Array.from(name)[0]?.toUpperCase()}
            </Text>
          </View>
          <View style={styles.grow}>
            <Text numberOfLines={1} style={text}>
              {name}
            </Text>
            {detail ? (
              <Text numberOfLines={1} style={[styles.detail, { color: tokens.mutedForeground }]}>
                {detail}
              </Text>
            ) : null}
          </View>
          <Text style={text}>{amount}</Text>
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
