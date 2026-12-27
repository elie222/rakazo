import { useLingui } from "@lingui/react/macro";
import type { DrawnMessage } from "@rakazo/chat-ui/use-drawn";
import { useDrawn } from "@rakazo/chat-ui/use-drawn";
import type { MoneyBlock, MoneyCategoryIcon, MoneySpending } from "@rakazo/contracts";
import type { MoneyCategoryRow, MoneyRow } from "@rakazo/core";
import { moneyList, moneySpending } from "@rakazo/core";
import { chartStyle, fontWeight, typeScale } from "@rakazo/ui-tokens";
import type { ComponentProps, ReactNode } from "react";
import { useState } from "react";
import type { ColorValue, StyleProp, TextStyle } from "react-native";
import { I18nManager, Pressable, StyleSheet, Text, View } from "react-native";
import { useReducedMotion } from "react-native-reanimated";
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
const partColor = (name: string | undefined, part: number, rest: ColorValue) =>
  (name && PART_COLORS[part]) || rest;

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
  personal: { ios: "heart", android: "heart-outline" },
  health: { ios: "cross", android: "medkit-outline" },
  other: { ios: "tag", android: "pricetag-outline" },
};

/** A spending, balances or transactions card, with everything it holds behind Show more. */
export function MoneyCard({
  message,
  block: { card, currency },
  actionProps,
}: {
  /** Set in the chat, where a new card draws itself. */
  message?: DrawnMessage;
  block: MoneyBlock;
  actionProps: MessageActionProps;
}) {
  const { t } = useLingui();
  const locale = useDateLocale();
  const tokens = useMobileTokens();
  const [open, setOpen] = useState(false);
  const drawn = useDrawn(0, useReducedMotion(), message);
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
  let pending: string | undefined;
  if (card.type === "spending") {
    const newest = moneySpending(card, currency, locale);
    pending = newest.pending;
    summary = (
      <>
        <View style={[styles.row, styles.header]}>
          <View style={styles.shrink}>
            <Text style={heading}>{title}</Text>
            {subtitle && <Text style={muted}>{subtitle}</Text>}
            <Total shown={newest} drawn={drawn} style={total} />
            <Text style={muted}>{newest.label}</Text>
          </View>
          <Ring rows={newest.cardRows} drawn={drawn} size={84} />
        </View>
        <Rows rows={newest.cardRows} />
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
          <View style={[styles.row, styles.footer]}>
            <Pending amount={pending} />
            <NativeActionButton
              label={t`Show more`}
              prominence="secondary"
              fill={false}
              style={styles.end}
              onPress={() => setOpen(true)}
            />
          </View>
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
  const drawn = useDrawn(back, useReducedMotion());
  const last = card.periods.length - 1;
  const muted = [styles.detail, { color: tokens.mutedForeground }];
  const arrow = (label: string, enabled: boolean, by: number) =>
    last > 0 && (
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
        {arrow(t`Earlier spending`, back < last, 1)}
        <View style={[styles.grow, styles.centered]}>
          <Text style={[styles.heading, { color: tokens.foreground }]}>{shown.label}</Text>
          {shown.range !== shown.label && <Text style={muted}>{shown.range}</Text>}
          {last > 0 && back === last && <Text style={muted}>{t`Earliest shown`}</Text>}
        </View>
        {arrow(t`Later spending`, back > 0, -1)}
      </View>
      <View style={styles.ring}>
        <Ring rows={shown.cardRows} drawn={drawn} size={220} />
        <View style={[StyleSheet.absoluteFill, styles.centered]}>
          {/* A long total shrinks to stay inside the ring. */}
          <Total
            shown={shown}
            drawn={drawn}
            style={[
              styles.ringTotal,
              {
                color: tokens.foreground,
                fontSize: Math.min(typeScale.title.fontSize, 250 / shown.total.length),
              },
            ]}
          />
          {shown.change && (
            <Text style={[muted, styles.ringChange]}>
              {t`${shown.change.percent} from ${shown.change.from}`}
            </Text>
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
          <Text style={muted}>{shown.label}</Text>
          <Rows rows={shown.largest} lines={false} />
        </View>
      )}
    </>
  );
}

/** While it counts up, the final total keeps the place and is what a screen reader finds. */
function Total({
  shown,
  drawn,
  style,
}: {
  shown: ReturnType<typeof moneySpending>;
  drawn: number;
  style: StyleProp<TextStyle>;
}) {
  return (
    <View>
      <Text style={[style, drawn < 1 && styles.unseen]}>{shown.total}</Text>
      {drawn < 1 && (
        <Text
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={[style, styles.counting]}
        >
          {shown.totalAt(drawn)}
        </Text>
      )}
    </View>
  );
}

/** Hidden from screen readers: the rows beside it say the same. */
function Ring({
  rows,
  drawn,
  size,
}: {
  rows: readonly MoneyCategoryRow[];
  drawn: number;
  size: number;
}) {
  const tokens = useMobileTokens();
  const parts = rows.filter(({ length }) => length > 0).length;
  // This radius makes the ring 100 units around, the unit of its parts.
  const circle = { cx: 21, cy: 21, r: 15.9155, fill: "none", strokeWidth: 5 };
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Svg width={size} height={size} viewBox="2 2 38 38" style={styles.fromTop}>
        {parts === 0 && <Circle {...circle} stroke={tokens.secondary} />}
        {rows.map(
          ({ name, start, length }, index) =>
            length > 0 &&
            drawn * 100 > start && (
              <Circle
                key={index}
                {...circle}
                stroke={partColor(name, index, tokens.mutedForeground)}
                strokeDasharray={[
                  Math.min(parts > 1 ? Math.max(length - 0.8, 0.2) : length, drawn * 100 - start),
                  100,
                ]}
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
  lines = true,
}: {
  rows: ReadonlyArray<Partial<MoneyCategoryRow & MoneyRow>>;
  percents?: boolean;
  lines?: boolean;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const text = [styles.body, { color: tokens.foreground }];
  const muted = [styles.detail, { color: tokens.mutedForeground }];
  return (
    <View>
      {rows.map(({ name, detail, icon, amount, percent }, index) => (
        <View key={index} style={[styles.row, styles.line]}>
          {lines && index > 0 && (
            <View style={[styles.rule, { start: icon ? 0 : 48, backgroundColor: tokens.border }]} />
          )}
          {icon ? (
            <NativeSymbol {...ICONS[icon]} color={partColor(name, index, tokens.mutedForeground)} />
          ) : (
            <View
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              style={[styles.mark, { backgroundColor: tokens.secondary }]}
            >
              <Text style={[styles.body, { color: tokens.mutedForeground }]}>
                {Array.from(name ?? "")[0]?.toUpperCase()}
              </Text>
            </View>
          )}
          <View style={styles.shrink}>
            <Text style={text}>{name ?? t`Other`}</Text>
            {detail ? <Text style={muted}>{detail}</Text> : null}
          </View>
          {percents && percent && <Text style={muted}>{percent}</Text>}
          <Text style={[text, styles.end]}>{amount}</Text>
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
    <Text style={[styles.detail, styles.shrink, { color: tokens.mutedForeground }]}>
      {t`${amount} pending, not in the total`}
    </Text>
  );
}

const styles = StyleSheet.create({
  summary: { gap: 12 },
  heading: typeScale.cardTitle,
  total: { fontSize: 28, lineHeight: 34, fontVariant: ["tabular-nums"] },
  ringTotal: {
    ...typeScale.title,
    fontWeight: fontWeight.semibold,
    fontVariant: ["tabular-nums"],
    textAlign: "center",
  },
  ringChange: { maxWidth: 150, textAlign: "center" },
  unseen: { color: "transparent" },
  counting: { position: "absolute", start: 0, end: 0 },
  body: { ...typeScale.body, fontVariant: ["tabular-nums"] },
  detail: typeScale.secondary,
  row: { flexDirection: "row", alignItems: "center", gap: 12 },
  header: { flexWrap: "wrap", justifyContent: "space-between" },
  footer: { flexWrap: "wrap" },
  line: { paddingVertical: 10 },
  rule: { position: "absolute", top: 0, end: 0, height: StyleSheet.hairlineWidth },
  grow: { flex: 1, minWidth: 0 },
  shrink: { flexShrink: 1 },
  end: { marginStart: "auto" },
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
