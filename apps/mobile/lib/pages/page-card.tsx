import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { PageIcon } from "@rakazo/chat-ui/native";
import type { MessageBlock, PageDetail } from "@rakazo/contracts";
import { createPageLists, pageCardSuperseded } from "@rakazo/core";
import { pageSharingLabel } from "@rakazo/i18n/page-review";
import { useRouter } from "expo-router";
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ViewInstance } from "react-native";
import { Pressable, StyleSheet, Text, View } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { SandboxedHtmlPreview } from "../../components/media/sandboxed-html-preview";
import { currentApiBase, rpc } from "../api/api";
import { useMobileTokens, useResolvedAppearance } from "../native/native";
import { ThreadMediaViewportContext } from "../thread/scroll/thread-media-viewport";
import { usePageCardDetail } from "./page-card-detail";
import { pageCardState, pageDocument, pageMessage, pagePreviewLayout } from "./pages";

type PageBlock = Extract<MessageBlock, { kind: "page" }>;

/** The thread's newest card for each page, from `newestPageCards`, as web reads it. */
export const NewestPageCards = createContext<ReadonlyMap<string, string>>(new Map());

/**
 * The page's top, drawn live at desktop width and scaled into the card. A page or viewer that
 * could not load says so in its place; the card still opens the page, which can try again.
 */
function PagePreview({
  detail,
  failed,
  width,
}: {
  detail: PageDetail | null;
  failed: boolean;
  width: number;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const theme = useResolvedAppearance();
  const [document, setDocument] = useState<string | null>(null);
  const [documentFailed, setDocumentFailed] = useState(false);
  const box = useRef<ViewInstance>(null);
  const viewport = useContext(ThreadMediaViewportContext);
  /** The document that draws with WebGL, and the one stopped because it is out of view. */
  const [webgl, setWebgl] = useState<string | null>(null);
  const [stopped, setStopped] = useState<string | null>(null);
  /** The document started once more after the phone gave its drawing up. */
  const [restarted, setRestarted] = useState<string | null>(null);
  useEffect(() => {
    if (!detail) return;
    let active = true;
    void pageDocument(
      currentApiBase(),
      { ...detail, pageId: detail.id },
      theme,
      t`This page couldn't be shown.`,
      { lists: true },
    )
      .then((html) => {
        if (!active) return;
        setDocument(html);
        setDocumentFailed(false);
      })
      .catch(() => {
        if (!active) return;
        setDocument(null);
        setDocumentFailed(true);
      });
    return () => {
      active = false;
    };
  }, [detail, theme, t]);
  // A phone blanks the oldest WebGL drawings beyond 8, so such a page runs only in view.
  useEffect(() => {
    if (!viewport || !box.current || document === null || webgl !== document) return;
    const stopObserving = viewport.observe(
      box.current,
      () => setStopped(null),
      () => setStopped(document),
    );
    viewport.refresh();
    return stopObserving;
  }, [viewport, document, webgl]);
  const pageId = detail?.id;
  const lists = useMemo(
    () =>
      pageId === undefined
        ? undefined
        : createPageLists({
            read: (input) => rpc("pages/readCollection", { ...input, pageId }),
          }),
    [pageId],
  );
  const layout = pagePreviewLayout(width);
  // A newer version keeps the older preview while it builds, but never past a failure.
  const unavailable = failed || documentFailed;
  return (
    <View
      ref={box}
      collapsable={false}
      pointerEvents="none"
      importantForAccessibility="no-hide-descendants"
      accessibilityElementsHidden
      style={{ height: layout.height, overflow: "hidden", backgroundColor: tokens.card }}
    >
      {unavailable ? (
        <Text style={[styles.unavailable, { color: tokens.mutedForeground }]}>
          {t`This page couldn't load`}
        </Text>
      ) : null}
      {document && stopped !== document && !unavailable && width > 0 ? (
        <View
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            width: layout.frameWidth,
            height: layout.frameHeight,
            transformOrigin: "0 0",
            transform: [{ scale: layout.scale }],
          }}
        >
          <SandboxedHtmlPreview
            key={restarted === document ? "restarted" : "first"}
            html={document}
            background={tokens.card}
            scrollEnabled={false}
            onMessage={(raw, answer) => {
              const message = pageMessage(raw);
              const type = (message as { type?: unknown } | null)?.type;
              if (type === "rakazo-page:webgl") {
                setWebgl(document);
              } else if (type === "rakazo-page:webgl-lost") {
                // A chat's cards start together, so those in view can lose their drawing before the
                // rest stop. One restart is enough, and a page that ends its own never loops.
                setRestarted(document);
              } else {
                lists?.receive(message, false, answer);
              }
            }}
          />
        </View>
      ) : null}
      <Svg style={styles.fade} width="100%" height={100}>
        <Defs>
          <LinearGradient id="page-fade" x1="0" y1="0" x2="0" y2="1">
            <Stop offset="0" stopColor={tokens.card} stopOpacity={0} />
            <Stop offset="1" stopColor={tokens.card} stopOpacity={1} />
          </LinearGradient>
        </Defs>
        <Rect width="100%" height={100} fill="url(#page-fade)" />
      </Svg>
    </View>
  );
}

/** A page in the chat: its live top half and a footer naming it. Opens the latest version. */
export function PageCard({ block, messageId }: { block: PageBlock; messageId: string }) {
  const router = useRouter();
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const [width, setWidth] = useState(0);
  const detail = usePageCardDetail(block);
  const newest = useContext(NewestPageCards);
  const state = pageCardState(block, detail);
  const updatedBelow = state.status === "ready" && pageCardSuperseded(newest, messageId, block);
  const sharing =
    state.status === "ready"
      ? pageSharingLabel(state.detail.visibility, state.detail.spaceWide)
      : undefined;
  const deleted = state.status === "deleted";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t`Open ${ph({ title: state.title })}`}
      testID="page-card"
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      disabled={deleted}
      onPress={() => router.push({ pathname: "/page", params: { pageId: block.pageId } })}
      style={({ pressed }) => [
        styles.card,
        {
          backgroundColor: tokens.card,
          borderColor: `${tokens.foreground}1F`,
          opacity: pressed ? 0.85 : 1,
        },
      ]}
    >
      {deleted ? null : (
        <PagePreview
          detail={state.status === "ready" ? state.detail : null}
          failed={state.status === "failed"}
          width={width}
        />
      )}
      <View style={[styles.footer, { borderTopColor: `${tokens.foreground}0A` }]}>
        <PageIcon colors={tokens} style={styles.icon} />
        <View style={styles.footerText}>
          <Text numberOfLines={1} style={[styles.title, { color: tokens.foreground }]}>
            {state.title}
          </Text>
          <Text numberOfLines={1} style={[styles.kind, { color: tokens.mutedForeground }]}>
            {deleted ? t`Deleted` : updatedBelow ? t`Updated below` : (sharing ?? t`Page`)}
          </Text>
        </View>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: {
    width: "100%",
    borderRadius: 24,
    borderWidth: 1,
    overflow: "hidden",
  },
  fade: { position: "absolute", left: 0, right: 0, bottom: 0 },
  unavailable: { fontSize: 15, textAlign: "center", marginTop: 40, paddingHorizontal: 20 },
  footer: {
    height: 72,
    flexDirection: "row",
    alignItems: "center",
    gap: 14.5,
    paddingLeft: 15.5,
    paddingRight: 20,
    borderTopWidth: 1,
  },
  icon: { transform: [{ translateY: -3 }] },
  footerText: { flex: 1, minWidth: 0 },
  title: { fontSize: 17, lineHeight: 22 },
  kind: { fontSize: 15, lineHeight: 20, marginTop: 4 },
});
