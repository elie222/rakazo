import { useLingui } from "@lingui/react/macro";
import type { BotAvatarSet } from "@rakazo/contracts";
import type {
  ProductChangelogAction,
  ProductChangelogColor,
  ProductChangelogEntry,
  ProductChangelogGraphic,
  ProductChangelogPreviewId,
  ProductChangelogSettingsSection,
} from "@rakazo/core";
import { PRODUCT_CHANGELOG, visibleProductChangelogEntries } from "@rakazo/core";
import { avatarPackSamples } from "@rakazo/core/illustrated-avatar";
import { bestEffort } from "@rakazo/logging/best-effort";
import { typeScale } from "@rakazo/ui-tokens";
import type { Href } from "expo-router";
import type { ReactNode } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Linking, Modal, Pressable, SafeAreaView, StyleSheet, Text, View } from "react-native";
import Svg, {
  Circle,
  Defs,
  G,
  Line,
  LinearGradient,
  Path,
  RadialGradient,
  Rect,
  Stop,
} from "react-native-svg";
import { reportChangelogAnalytics } from "../../lib/api/changelog-analytics";
import type { MobileMe } from "../../lib/api/mobile-types";
import { mobileTokens } from "../../lib/appearance/appearance";
import { hapticSelection } from "../../lib/native/haptics";
import { native, useThemedStyles } from "../../lib/native/native";
import { accountRpcQuery, queryClient, useSave } from "../../lib/query/query";
import { ACCOUNT_SETTINGS } from "../../lib/query/settings-target";
import { BotAvatar } from "../bots/bot-avatar";
import { NativeSymbol } from "../native/native-symbol";
import { OnboardingChecklist } from "./onboarding-checklist";

const AVATAR_PREVIEW_SETS: readonly BotAvatarSet[] = ["organic", "graphic", "matte", "birds"];

function resolveColor(
  token: ProductChangelogColor | undefined,
  palette: ReturnType<typeof mobileTokens>,
): string | undefined {
  switch (token) {
    case "foreground":
      return palette.foreground;
    case "muted":
      return palette.muted;
    case "border":
      return palette.border;
    case "background":
      return palette.background;
    case "card":
      return palette.card;
    case "none":
      return "none";
    case undefined:
      return undefined;
    default:
      return token;
  }
}

function mobileSettingsHref(section: ProductChangelogSettingsSection): Href {
  switch (section) {
    case "general":
      return "/general";
    case "organization":
      return "/organization";
    case "spaces":
      return "/spaces";
    case "space":
      return "/space";
    case "models":
      return "/models";
    case "memory":
      return "/memory";
    case "voice":
      return "/voice";
    case "confirmations":
      return "/approvals";
    case "vault":
      return "/vault";
    case "messaging":
      return "/messaging";
    case "wallet":
      return "/wallet";
    case "computer":
      return "/computers";
    case "labs":
      return "/labs";
    case "billing":
    case "usage":
      return "/billing";
    case "updates":
      return "/account";
  }
}

function renderMobileSvgNode(
  node: ProductChangelogGraphic["nodes"][number],
  key: string,
  palette: ReturnType<typeof mobileTokens>,
): ReactNode {
  if (node.tag === "g") {
    return (
      <G key={key} transform={node.transform} opacity={node.opacity}>
        {node.children.map((child, index) =>
          renderMobileSvgNode(child, `${key}-${index}`, palette),
        )}
      </G>
    );
  }
  if (node.tag === "rect") {
    return (
      <Rect
        key={key}
        x={node.x}
        y={node.y}
        width={node.width}
        height={node.height}
        rx={node.rx}
        fill={resolveColor(node.fill, palette)}
        stroke={resolveColor(node.stroke, palette)}
        strokeWidth={node.strokeWidth}
        opacity={node.opacity}
      />
    );
  }
  if (node.tag === "circle") {
    return (
      <Circle
        key={key}
        cx={node.cx}
        cy={node.cy}
        r={node.r}
        fill={resolveColor(node.fill, palette)}
        stroke={resolveColor(node.stroke, palette)}
        strokeWidth={node.strokeWidth}
        opacity={node.opacity}
      />
    );
  }
  if (node.tag === "path") {
    return (
      <Path
        key={key}
        d={node.d}
        fill={resolveColor(node.fill, palette)}
        stroke={resolveColor(node.stroke, palette)}
        strokeWidth={node.strokeWidth}
        strokeLinecap={node.strokeLinecap}
        strokeLinejoin={node.strokeLinejoin}
        opacity={node.opacity}
      />
    );
  }
  return (
    <Line
      key={key}
      x1={node.x1}
      y1={node.y1}
      x2={node.x2}
      y2={node.y2}
      stroke={resolveColor(node.stroke, palette)}
      strokeWidth={node.strokeWidth}
      strokeLinecap={node.strokeLinecap}
      opacity={node.opacity}
    />
  );
}

function ChangelogGraphic({
  graphic,
  palette,
}: {
  graphic: ProductChangelogGraphic;
  palette: ReturnType<typeof mobileTokens>;
}) {
  return (
    <Svg width="100%" height={76} viewBox={graphic.viewBox} preserveAspectRatio="xMidYMid slice">
      {graphic.gradients?.length ? (
        <Defs>
          {graphic.gradients.map((gradient) =>
            gradient.kind === "radial" ? (
              <RadialGradient
                key={gradient.id}
                id={gradient.id}
                cx={gradient.cx}
                cy={gradient.cy}
                r={gradient.r}
              >
                {gradient.stops.map((stop, index) => (
                  <Stop
                    key={`${gradient.id}-${index}`}
                    offset={stop.offset}
                    stopColor={resolveColor(stop.color, palette)}
                    stopOpacity={stop.opacity}
                  />
                ))}
              </RadialGradient>
            ) : (
              <LinearGradient
                key={gradient.id}
                id={gradient.id}
                x1={gradient.x1}
                y1={gradient.y1}
                x2={gradient.x2}
                y2={gradient.y2}
              >
                {gradient.stops.map((stop, index) => (
                  <Stop
                    key={`${gradient.id}-${index}`}
                    offset={stop.offset}
                    stopColor={resolveColor(stop.color, palette)}
                    stopOpacity={stop.opacity}
                  />
                ))}
              </LinearGradient>
            ),
          )}
        </Defs>
      ) : null}
      {graphic.nodes.map((node, index) =>
        renderMobileSvgNode(node, `${node.tag}-${index}`, palette),
      )}
    </Svg>
  );
}

function ChangelogPreview({
  id,
  styles,
}: {
  id: ProductChangelogPreviewId;
  styles: ReturnType<typeof createStyles>;
}) {
  if (id === "bot-avatar-styles") {
    return (
      <View style={styles.previewRow}>
        {AVATAR_PREVIEW_SETS.map((set, idx) => {
          const sample = avatarPackSamples[idx % avatarPackSamples.length]!;
          const selected = set === "matte";
          return (
            <View key={set} style={[styles.previewTile, selected && styles.previewTileSelected]}>
              <BotAvatar
                size={32}
                color={sample.color}
                avatarSet={set}
                identity={sample.identity}
              />
            </View>
          );
        })}
      </View>
    );
  }
  if (id === "dev-sandboxes") {
    return (
      <View style={styles.sandboxPreview}>
        <View style={styles.sandboxHeader}>
          <Text style={styles.sandboxTitle}>linux-sandbox</Text>
          <Text style={styles.sandboxBadge}>Ready</Text>
        </View>
        <Text style={styles.sandboxCmd}>$ pnpm test --run</Text>
      </View>
    );
  }
  return null;
}

/** Renders either onboarding or product changelog so promo cards never stack in the inbox. */
export function InboxPromoCard({
  enabled,
  checklist,
  me,
  onWriteMessage,
  onNavigate,
  onCreateBot,
  onOpenRoutines,
}: {
  enabled: boolean;
  checklist: Parameters<typeof OnboardingChecklist>[0]["checklist"];
  me: Partial<Pick<MobileMe, "accountCreatedAt" | "dismissedChangelogIds">> | null | undefined;
  onWriteMessage: () => void;
  onNavigate: (href: Href) => void;
  onCreateBot: () => void;
  onOpenRoutines: () => void;
}) {
  if (!enabled) return null;
  if (checklist.visible) {
    return (
      <OnboardingChecklist
        checklist={checklist}
        onWriteMessage={onWriteMessage}
        onOpenIntegrations={() => onNavigate("/integrations")}
        onOpenRoutines={onOpenRoutines}
        onCreateBot={onCreateBot}
      />
    );
  }
  if (!me) return null;
  return (
    <ProductChangelogCard
      me={me}
      onNavigate={onNavigate}
      onCreateBot={onCreateBot}
      onOpenRoutines={onOpenRoutines}
    />
  );
}

/** Non-blocking inbox card announcing curated product updates on mobile. */
export function ProductChangelogCard({
  me,
  onNavigate,
  onCreateBot,
  onOpenRoutines,
  entries = PRODUCT_CHANGELOG,
}: {
  me: Partial<Pick<MobileMe, "accountCreatedAt" | "dismissedChangelogIds">> | null | undefined;
  onNavigate: (href: Href) => void;
  onCreateBot: () => void;
  onOpenRoutines: () => void;
  entries?: readonly ProductChangelogEntry[];
}) {
  const { t } = useLingui();
  const palette = mobileTokens();
  const styles = useThemedStyles(createStyles);
  const [optimisticDismissed, setOptimisticDismissed] = useState<string[]>([]);
  const [index, setIndex] = useState(0);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const viewedIds = useRef(new Set<string>());

  const visible = useMemo(() => {
    if (!me) return [];
    const dismissedIds = [...(me.dismissedChangelogIds ?? []), ...optimisticDismissed];
    return visibleProductChangelogEntries({
      entries,
      dismissedIds,
      accountCreatedAt: me.accountCreatedAt,
      platform: "mobile",
    });
  }, [entries, me, optimisticDismissed]);

  const dismissSave = useSave({
    target: ACCOUNT_SETTINGS,
    save: async (ids: readonly string[], send) => {
      const meQuery = accountRpcQuery("me");
      const next = await send("preferences/update", { dismissChangelogIds: [...ids] });
      return { meQueryKey: meQuery.queryKey, next };
    },
    onSaved: ({ meQueryKey, next }) => {
      queryClient.setQueryData(meQueryKey, next);
    },
    onFailed: (_error, ids) => {
      setOptimisticDismissed((prev) => prev.filter((id) => !ids.includes(id)));
    },
  });

  const currentIndex = visible.length > 0 ? Math.min(index, visible.length - 1) : 0;
  const entry = visible[currentIndex];

  useEffect(() => {
    if (!entry || viewedIds.current.has(entry.id)) return;
    viewedIds.current.add(entry.id);
    reportChangelogAnalytics(entry.id, "viewed");
  }, [entry?.id]);

  if (!entry) return null;

  function dismiss(ids: readonly string[], recordDismissEntryId?: string) {
    hapticSelection();
    if (recordDismissEntryId) reportChangelogAnalytics(recordDismissEntryId, "dismissed");
    setOptimisticDismissed((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.add(id);
      return [...next];
    });
    dismissSave.run(ids);
  }

  function dismissAllVisible() {
    setDetailsOpen(false);
    dismiss(
      visible.map((item) => item.id),
      entry?.id,
    );
  }

  function runAction(action: ProductChangelogAction, entryId: string) {
    setDetailsOpen(false);
    reportChangelogAnalytics(entryId, "cta_clicked");
    dismiss([entryId]);
    switch (action.kind) {
      case "settings":
        onNavigate(mobileSettingsHref(action.section));
        break;
      case "integrations":
        onNavigate("/integrations");
        break;
      case "skills":
        onNavigate("/skills");
        break;
      case "templates":
        onNavigate("/bot-templates");
        break;
      case "new-bot":
        onCreateBot();
        break;
      case "routines":
        onOpenRoutines();
        break;
      case "url":
        void bestEffort("open changelog url", Linking.openURL(action.href));
        break;
    }
  }

  return (
    <View style={styles.container} testID="product-changelog-card">
      <View style={styles.card}>
        <View style={styles.header}>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              hapticSelection();
              reportChangelogAnalytics(entry.id, "opened_details");
              setDetailsOpen(true);
            }}
            style={styles.headerCopy}
          >
            <Text style={styles.title}>{entry.title}</Text>
            <Text style={styles.summary}>{entry.summary}</Text>
          </Pressable>
          <View style={styles.headerActions}>
            {visible.length > 1 ? (
              <>
                <Text style={styles.counter}>
                  {currentIndex + 1}/{visible.length}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t`Previous update`}
                  disabled={currentIndex === 0}
                  hitSlop={6}
                  onPress={() => {
                    hapticSelection();
                    setIndex((i) => Math.max(0, i - 1));
                  }}
                  style={({ pressed }) => [
                    styles.iconButton,
                    (pressed || currentIndex === 0) && styles.pressed,
                  ]}
                >
                  <NativeSymbol
                    ios="chevron.left"
                    android="chevron-back"
                    size={12}
                    color={native.secondaryLabel}
                  />
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t`Next update`}
                  disabled={currentIndex >= visible.length - 1}
                  hitSlop={6}
                  onPress={() => {
                    hapticSelection();
                    setIndex((i) => Math.min(visible.length - 1, i + 1));
                  }}
                  style={({ pressed }) => [
                    styles.iconButton,
                    (pressed || currentIndex >= visible.length - 1) && styles.pressed,
                  ]}
                >
                  <NativeSymbol
                    ios="chevron.right"
                    android="chevron-forward"
                    size={12}
                    color={native.secondaryLabel}
                  />
                </Pressable>
              </>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t`Dismiss`}
              hitSlop={8}
              onPress={dismissAllVisible}
              style={({ pressed }) => [styles.iconButton, pressed && styles.pressed]}
            >
              <NativeSymbol ios="xmark" android="close" size={12} color={native.secondaryLabel} />
            </Pressable>
          </View>
        </View>

        <Pressable
          accessibilityRole="button"
          onPress={() => {
            hapticSelection();
            reportChangelogAnalytics(entry.id, "opened_details");
            setDetailsOpen(true);
          }}
        >
          {entry.preview ? (
            <ChangelogPreview id={entry.preview} styles={styles} />
          ) : entry.graphic ? (
            <View style={styles.graphicWrap}>
              <ChangelogGraphic graphic={entry.graphic} palette={palette} />
            </View>
          ) : null}
        </Pressable>

        {entry.action && entry.actionLabel ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => runAction(entry.action!, entry.id)}
            style={({ pressed }) => [styles.actionButton, pressed && styles.actionPressed]}
          >
            <Text numberOfLines={1} style={styles.actionLabel}>
              {entry.actionLabel}
            </Text>
            <NativeSymbol
              ios="arrow.right"
              android="arrow-forward"
              size={13}
              color={palette.primaryForeground}
            />
          </Pressable>
        ) : null}
      </View>

      <Modal
        visible={detailsOpen}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setDetailsOpen(false)}
      >
        <SafeAreaView style={styles.modalScreen}>
          <View style={styles.modalHeader}>
            <Text style={styles.modalTitle}>{entry.title}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t`Close`}
              hitSlop={8}
              onPress={() => setDetailsOpen(false)}
              style={({ pressed }) => [styles.iconButton, pressed && styles.pressed]}
            >
              <NativeSymbol ios="xmark" android="close" size={14} color={native.secondaryLabel} />
            </Pressable>
          </View>
          <Text style={styles.modalDetails}>{entry.details ?? entry.summary}</Text>
          {entry.preview ? (
            <ChangelogPreview id={entry.preview} styles={styles} />
          ) : entry.graphic ? (
            <View style={styles.graphicWrap}>
              <ChangelogGraphic graphic={entry.graphic} palette={palette} />
            </View>
          ) : null}
          <View style={styles.modalActions}>
            {entry.action && entry.actionLabel ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => runAction(entry.action!, entry.id)}
                style={({ pressed }) => [styles.actionButton, pressed && styles.actionPressed]}
              >
                <Text numberOfLines={1} style={styles.actionLabel}>
                  {entry.actionLabel}
                </Text>
                <NativeSymbol
                  ios="arrow.right"
                  android="arrow-forward"
                  size={13}
                  color={palette.primaryForeground}
                />
              </Pressable>
            ) : null}
            {entry.readMoreUrl ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  reportChangelogAnalytics(entry.id, "read_more_clicked");
                  void bestEffort("open changelog read more", Linking.openURL(entry.readMoreUrl!));
                }}
                style={({ pressed }) => [styles.readMoreButton, pressed && styles.pressed]}
              >
                <Text style={styles.readMoreLabel}>{t`Read more`}</Text>
                <NativeSymbol
                  ios="arrow.up.right"
                  android="open-outline"
                  size={13}
                  color={native.secondaryLabel}
                />
              </Pressable>
            ) : null}
          </View>
        </SafeAreaView>
      </Modal>
    </View>
  );
}

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    container: {
      paddingHorizontal: 16,
      paddingTop: 4,
      paddingBottom: 10,
    },
    card: {
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderRadius: 14,
      backgroundColor: native.groupedCell,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: native.separator,
    },
    header: {
      flexDirection: "row",
      alignItems: "flex-start",
      justifyContent: "space-between",
      gap: 8,
    },
    headerCopy: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    headerActions: {
      flexDirection: "row",
      alignItems: "center",
      gap: 2,
      marginRight: -4,
      marginTop: -2,
    },
    counter: {
      ...typeScale.caption,
      color: native.secondaryLabel,
      fontVariant: ["tabular-nums"],
      marginRight: 2,
    },
    iconButton: {
      width: 24,
      height: 24,
      borderRadius: 12,
      alignItems: "center",
      justifyContent: "center",
    },
    pressed: {
      opacity: 0.45,
    },
    title: {
      ...typeScale.secondary,
      fontWeight: "600",
      color: native.label,
    },
    summary: {
      ...typeScale.caption,
      color: native.secondaryLabel,
    },
    previewRow: {
      marginTop: 10,
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      padding: 6,
      borderRadius: 10,
      backgroundColor: tokens.muted,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: native.separator,
    },
    previewTile: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      paddingVertical: 6,
      borderRadius: 8,
      opacity: 0.85,
    },
    previewTileSelected: {
      opacity: 1,
      backgroundColor: tokens.background,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: native.separator,
    },
    sandboxPreview: {
      marginTop: 10,
      paddingHorizontal: 10,
      paddingVertical: 8,
      borderRadius: 10,
      backgroundColor: tokens.muted,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: native.separator,
      gap: 4,
    },
    sandboxHeader: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
    },
    sandboxTitle: {
      ...typeScale.caption,
      fontWeight: "600",
      color: native.label,
    },
    sandboxBadge: {
      ...typeScale.caption,
      fontWeight: "500",
      color: tokens.success,
    },
    sandboxCmd: {
      ...typeScale.caption,
      color: native.secondaryLabel,
    },
    graphicWrap: {
      marginTop: 10,
      borderRadius: 10,
      overflow: "hidden",
      backgroundColor: tokens.muted,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: native.separator,
    },
    actionButton: {
      marginTop: 10,
      paddingHorizontal: 12,
      paddingVertical: 9,
      borderRadius: 9,
      backgroundColor: tokens.primary,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 8,
    },
    actionPressed: {
      opacity: 0.82,
    },
    actionLabel: {
      flex: 1,
      minWidth: 0,
      ...typeScale.secondary,
      fontWeight: "600",
      color: tokens.primaryForeground,
    },
    modalScreen: {
      flex: 1,
      backgroundColor: tokens.background,
      padding: 20,
    },
    modalHeader: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 12,
    },
    modalTitle: {
      flex: 1,
      ...typeScale.title,
      fontWeight: "600",
      color: native.label,
    },
    modalDetails: {
      marginTop: 10,
      ...typeScale.body,
      color: native.secondaryLabel,
    },
    modalActions: {
      marginTop: 16,
      gap: 8,
    },
    readMoreButton: {
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderRadius: 9,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: native.separator,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 6,
    },
    readMoreLabel: {
      ...typeScale.secondary,
      fontWeight: "500",
      color: native.label,
    },
  });
}
