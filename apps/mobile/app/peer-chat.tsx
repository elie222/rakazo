import { useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/native";
import type { PeerConversation } from "@rakazo/core";
import {
  botNameColor,
  displayName,
  loadPeerHistory,
  newestPageCards,
  peerConversations,
  productTextLines,
} from "@rakazo/core";
import { typeScale } from "@rakazo/ui-tokens";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useMemo, useRef } from "react";
import type { ScrollViewInstance, ViewInstance } from "react-native";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { InlineImageAttachment } from "../components/media/inline-image-attachment";
import { GlassSurface } from "../components/native/glass-surface";
import { glassHeaderOptions } from "../components/native/glass-title";
import { NativeActionButton } from "../components/native/native-action-button";
import { SheetCloseButton } from "../components/native/sheet-close-button";
import { errorText } from "../lib/api/user-error";
import { mobileTokens } from "../lib/appearance/appearance";
import { openMobileArtifact } from "../lib/artifacts/artifact-open";
import { useFloatingHeaderInset } from "../lib/layout/floating-header";
import { useSideInsets } from "../lib/layout/side-insets";
import { isInlineImageBlock } from "../lib/messages/inline-image";
import { native, useResolvedAppearance, useThemedStyles } from "../lib/native/native";
import { HEADER_CONTROL_SIZE, iosAtLeast } from "../lib/native/native-controls";
import { NewestPageCards, PageCard } from "../lib/pages/page-card";
import { useChatOnScreen } from "../lib/pages/page-card-detail";
import { queryClient, rpcQuery, taggedQueryKey } from "../lib/query/query";
import { useScreenQuery } from "../lib/query/screen-query";
import {
  ThreadMediaViewportContext,
  ThreadMediaViewportIdleCheck,
  threadMediaViewport,
} from "../lib/thread/scroll/thread-media-viewport";

/** View-only bot-to-bot exchange, opened from a Messaged / Message from chip in a bot's chat. */
export default function PeerChat() {
  useChatOnScreen();
  const router = useRouter();
  const close = () => router.back();
  const headerInset = useFloatingHeaderInset();
  const sideInsets = useSideInsets();
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const colorScheme = useResolvedAppearance();
  const tokens = mobileTokens();
  const params = useLocalSearchParams<{
    botId?: string;
    botName?: string;
    peerBotId?: string;
    peerBotName?: string;
    botColor?: string;
    peerBotColor?: string;
  }>();
  const botTint = botNameColor(params.botColor, tokens);
  const peerTint = botNameColor(params.peerBotColor, tokens);
  const botId = params.botId ?? "";
  const peerBotId = params.peerBotId ?? "";
  const botName = displayName(params.botName, t`Bot`);
  const pageRead = (before?: number) =>
    rpcQuery("threads/messages", { botId, before, includePeerRuns: true });
  const historyRead = {
    queryKey: taggedQueryKey<PeerConversation | null>([...pageRead().queryKey, "peer", peerBotId]),
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const messages = await loadPeerHistory({
        signal,
        // Each page is its own request, cancelled with the page: a retry never joins one given up.
        loadPage: async (before, pageSignal) => {
          const page = pageRead(before);
          return await page.queryFn({
            client: queryClient,
            queryKey: page.queryKey,
            signal: pageSignal,
            meta: undefined,
          });
        },
      });
      const sources = messages.map((message) => ({
        ...message,
        createdAt: message.createdAt ?? "",
      }));
      return peerConversations(sources).find((entry) => entry.peerBotId === peerBotId) ?? null;
    },
    gcTime: 0,
  };
  const history = useScreenQuery(historyRead, { enabled: Boolean(botId && peerBotId) });
  const { refetch } = history;
  const retry = () => void refetch();
  const state:
    | { kind: "loading" }
    | { kind: "failed" }
    | { kind: "ready"; chat: PeerConversation | null } =
    // A failed re-read keeps the chat already on screen.
    history.data !== undefined
      ? { kind: "ready", chat: history.data }
      : history.isError && !history.isFetching
        ? { kind: "failed" }
        : { kind: "loading" };
  const scrollRef = useRef<ScrollViewInstance>(null);
  const userScrolled = useRef(false);
  const screen = useRef<ViewInstance>(null);
  const mediaViewport = useMemo(() => threadMediaViewport(() => screen.current), []);

  const chat = state.kind === "ready" ? state.chat : null;
  const newestPages = newestPageCards(
    (chat?.messages ?? []).map((message) => ({
      id: message.messageId,
      blocks: message.blocks ?? [],
    })),
  );
  const peerName = displayName(chat?.peerBotName ?? params.peerBotName, t`Bot`);
  return (
    <View ref={screen} collapsable={false} style={[styles.screen, sideInsets]}>
      <ThreadMediaViewportIdleCheck viewport={mediaViewport} />
      <Stack.Screen
        options={{
          ...glassHeaderOptions(""),
          headerBackVisible: false,
          headerTitleAlign: "center",
          // Keep the SwiftUI button in the title row. A standalone bar item moves to the Duo side rail.
          headerLeft: () =>
            iosAtLeast(26) ? (
              <NativeActionButton
                accessibilityLabel={t`Close`}
                icon={{ ios: "xmark", android: "close" }}
                prominence="quiet"
                style={{ minWidth: 40, minHeight: HEADER_CONTROL_SIZE }}
                onPress={close}
              />
            ) : (
              <SheetCloseButton onPress={close} />
            ),
          headerTitle: () => (
            <GlassSurface style={styles.pill} fallbackStyle={styles.pillFallback}>
              <Text numberOfLines={1} style={[styles.name, { color: botTint }]}>
                {botName}
              </Text>
              <Text style={styles.muted}>⇄</Text>
              <Text numberOfLines={1} style={[styles.name, { color: peerTint }]}>
                {peerName}
              </Text>
            </GlassSurface>
          ),
        }}
      />
      <ScrollView
        ref={scrollRef}
        // Opens at the latest message like a chat; older ones are above.
        onContentSizeChange={() => {
          if (!userScrolled.current) scrollRef.current?.scrollToEnd({ animated: false });
          mediaViewport.requestRefresh();
        }}
        onLayout={mediaViewport.requestRefresh}
        onScroll={mediaViewport.requestRefresh}
        scrollEventThrottle={16}
        onScrollBeginDrag={() => {
          userScrolled.current = true;
        }}
        style={styles.screen}
        contentContainerStyle={[styles.content, { paddingTop: headerInset + 16 }]}
        contentInsetAdjustmentBehavior="never"
      >
        {state.kind === "loading" ? (
          <View style={styles.center}>
            <ActivityIndicator color={tokens.mutedForeground} />
          </View>
        ) : state.kind === "failed" ? (
          <View style={styles.center}>
            <Text style={styles.muted}>{t`Could not load this chat.`}</Text>
            <Pressable accessibilityRole="button" onPress={retry} hitSlop={8}>
              <Text style={styles.retry}>{t`Try again`}</Text>
            </Pressable>
          </View>
        ) : !chat?.messages.length ? (
          <View style={styles.center}>
            <Text style={styles.muted}>{t`No messages yet`}</Text>
          </View>
        ) : (
          chat.messages.map((item, index) => {
            const sent = item.direction === "sent";
            const hasInlineImages = item.blocks?.some(isInlineImageBlock);
            return (
              <View
                key={`${item.messageId}-${index}`}
                style={[
                  styles.message,
                  item.blocks?.some((block) => block.kind === "page") && { width: "85%" },
                  sent ? styles.sent : styles.received,
                  hasInlineImages ? { gap: 8 } : styles.bubble,
                ]}
              >
                <View style={hasInlineImages ? styles.bubble : undefined}>
                  <Text
                    style={[
                      styles.speaker,
                      {
                        color: sent ? botTint : peerTint,
                      },
                    ]}
                    numberOfLines={1}
                  >
                    {sent ? botName : peerName}
                  </Text>
                  <ChatMarkdown palette={tokens} colorScheme={colorScheme}>
                    {item.text}
                  </ChatMarkdown>
                </View>
                {item.blocks?.map((block, index) => {
                  if (block.kind === "page")
                    return (
                      <NewestPageCards.Provider key={index} value={newestPages}>
                        <ThreadMediaViewportContext value={mediaViewport}>
                          <PageCard block={block} messageId={item.messageId} />
                        </ThreadMediaViewportContext>
                      </NewestPageCards.Provider>
                    );
                  if (block.kind === "chart")
                    return <Text key={index} style={styles.muted}>{`[chart: ${block.name}]`}</Text>;
                  if (block.kind === "products")
                    return (
                      <Text key={index} style={styles.muted}>
                        {productTextLines(block).join("\n")}
                      </Text>
                    );
                  if (block.kind !== "file" && block.kind !== "image") return null;
                  if (isInlineImageBlock(block))
                    return (
                      <InlineImageAttachment
                        key={index}
                        threadTarget={{ botId }}
                        artifactId={block.artifactId}
                        name={block.name}
                        mimeType={block.mimeType}
                        labelColor={tokens.foreground}
                        onOpen={() =>
                          router.push({
                            pathname: "/image",
                            params: {
                              botId,
                              artifactId: block.artifactId,
                              name: block.name,
                              mimeType: block.mimeType,
                            },
                          })
                        }
                      />
                    );
                  return (
                    <View key={index} style={hasInlineImages ? styles.bubble : undefined}>
                      <NativeActionButton
                        label={block.name}
                        prominence="plain"
                        onPress={() =>
                          void openMobileArtifact(
                            { botId },
                            block.artifactId,
                            block.name,
                            block.mimeType,
                          ).catch((error) =>
                            Alert.alert(t`Could not open file`, errorText(error, t`Try again.`)),
                          )
                        }
                      />
                    </View>
                  );
                })}
              </View>
            );
          })
        )}
      </ScrollView>
    </View>
  );
}

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    pill: {
      alignSelf: "center",
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      paddingHorizontal: 16,
      // Match the native glass around the leading toolbar button.
      ...(iosAtLeast(26)
        ? { height: iosAtLeast(27) ? 48 : HEADER_CONTROL_SIZE }
        : { paddingVertical: 8 }),
    },
    pillFallback: { borderRadius: 24, backgroundColor: tokens.muted },
    name: { ...typeScale.footnote, fontWeight: "600", flexShrink: 1 },
    screen: { flex: 1, backgroundColor: native.page },
    content: { flexGrow: 1, paddingHorizontal: 16, paddingVertical: 16, gap: 10 },
    center: { flex: 1, alignItems: "center", justifyContent: "center", gap: 12 },
    muted: { color: tokens.mutedForeground, ...typeScale.body, textAlign: "center" },
    retry: { color: tokens.link, ...typeScale.body },
    message: { maxWidth: "85%" },
    bubble: {
      borderRadius: 20,
      paddingHorizontal: 14,
      paddingVertical: 9,
      backgroundColor: tokens.muted,
    },
    sent: { alignSelf: "flex-end" },
    received: { alignSelf: "flex-start" },
    speaker: { color: tokens.mutedForeground, ...typeScale.footnote, marginBottom: 4 },
  });
}
