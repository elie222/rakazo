import { useLingui } from "@lingui/react/macro";
import type { MessageBlock } from "@rakazo/contracts";
import { typeScale } from "@rakazo/ui-tokens";
import { useQuery } from "@tanstack/react-query";
import { memo, useMemo, useState } from "react";
import type { ViewProps } from "react-native";
import { StyleSheet, Text, View } from "react-native";
import { currentApiBase } from "../../lib/api/api";
import {
  CHART_MIN_HEIGHT,
  chartCardDocument,
  chartCardHeight,
} from "../../lib/messages/chart-webview";
import { useMobileTokens, useResolvedAppearance } from "../../lib/native/native";
import { loadChartRuntime } from "../../lib/pages/page-runtime";
import { accountQuery, queryClient } from "../../lib/query/query";
import { SandboxedHtmlPreview } from "../media/sandboxed-html-preview";

/** iOS ends a background app's viewers to free memory; one that keeps ending cannot draw. */
const MAX_VIEWER_EXITS = 3;

/** What each chart took, so one scrolled back to returns at its size and the chat stays still. */
const heights = new WeakMap<object, number>();

/** A bot's chart, drawn by the shared chart viewer in a WebView that reaches nothing outside it. */
export const ChartCard = memo(function ChartCard({
  block,
  actionProps,
}: {
  block: Extract<MessageBlock, { kind: "chart" }>;
  /** The message's actions, which a screen reader offers on the chart. */
  actionProps?: Pick<ViewProps, "accessibilityActions" | "onAccessibilityAction">;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const theme = useResolvedAppearance();
  const { data: runtime, isError } = useQuery(
    accountQuery("chart-runtime", () => loadChartRuntime(currentApiBase())),
    queryClient,
  );
  const [height, setHeight] = useState(() => heights.get(block) ?? CHART_MIN_HEIGHT);
  const [viewerExits, setViewerExits] = useState(0);
  const html = useMemo(
    () => (runtime === undefined ? null : chartCardDocument(runtime, block, theme)),
    [runtime, block, theme],
  );
  const title = typeof block.spec.title === "string" ? block.spec.title : undefined;
  const accessibility = {
    accessible: true,
    accessibilityActions: actionProps?.accessibilityActions,
    onAccessibilityAction: actionProps?.onAccessibilityAction,
  };

  if ((isError && !html) || viewerExits >= MAX_VIEWER_EXITS) {
    return (
      <View
        {...accessibility}
        style={[styles.card, styles.failed, { backgroundColor: tokens.muted }]}
      >
        {title ? <Text style={[typeScale.body, { color: tokens.foreground }]}>{title}</Text> : null}
        <Text style={[typeScale.secondary, { color: tokens.mutedForeground }]}>
          {t`Could not render chart`}
        </Text>
      </View>
    );
  }
  return (
    <View
      {...accessibility}
      accessibilityRole="image"
      accessibilityLabel={title}
      style={[styles.card, { height, backgroundColor: tokens.muted }]}
    >
      {html ? (
        <SandboxedHtmlPreview
          key={viewerExits}
          html={html}
          background="transparent"
          scrollEnabled={false}
          onMessage={(data) => {
            const needed = chartCardHeight(data);
            if (needed === null) return;
            heights.set(block, needed);
            setHeight(needed);
          }}
          onFailure={() => setViewerExits((exits) => exits + 1)}
        />
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  card: { width: "100%", borderRadius: 20, overflow: "hidden" },
  failed: { paddingHorizontal: 14, paddingVertical: 12, gap: 4 },
});
