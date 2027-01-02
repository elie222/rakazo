import { useLingui } from "@lingui/react/macro";
import { useNativeLinkConfirm } from "@rakazo/chat-ui/native";
import type { PageDetail } from "@rakazo/contracts";
import { MAX_REPLY_QUOTES, pageOffersRoutine } from "@rakazo/contracts";
import type { PageCitation } from "@rakazo/core";
import {
  citationKey,
  pageAskAnswer,
  pageAskRequest,
  pageCitationText,
  pageCopyRequest,
  pageCopyResult,
  pageLinkRequest,
  pageReplyText,
  pageRoutineActionRequest,
  pageSelectionRequest,
  pageSourceAnswer,
  pageSourceRequest,
  pageStateRequest,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { webTokensForAppearance } from "@rakazo/ui-tokens";
import * as Clipboard from "expo-clipboard";
import { Stack, useFocusEffect, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ReplyDismissButton } from "../components/composer/reply-dismiss-button";
import { SandboxedHtmlPreview } from "../components/media/sandboxed-html-preview";
import { NativeActionButton } from "../components/native/native-action-button";
import type { PagePinMenuProps } from "../components/pages/page-pin-menu";
import { PagePinMenu } from "../components/pages/page-pin-menu";
import { QuoteSheet } from "../components/thread/quote-sheet";
import { currentApiBase } from "../lib/api/api";
import { errorText } from "../lib/api/user-error";
import { useTopBarInset } from "../lib/layout/floating-header";
import { useSideInsets } from "../lib/layout/side-insets";
import { useMobileTokens, useResolvedAppearance } from "../lib/native/native";
import { HEADER_CONTROL_SIZE } from "../lib/native/native-controls";
import { askPageBot } from "../lib/pages/page-ask";
import { usePageLists } from "../lib/pages/page-lists";
import { PageLoadFailure } from "../lib/pages/page-load-failure";
import { usePageRoutineAction } from "../lib/pages/page-routine-action";
import { createPageSourceReader } from "../lib/pages/page-source";
import { usePageStateSaver } from "../lib/pages/page-state";
import { openWidgetSpace, usePageWidgetAction } from "../lib/pages/page-widget";
import {
  chatOnScreen,
  getLatestPage,
  offerPageComment,
  offerPageReply,
  pageActionAllowed,
  pageChat,
  pageDocument,
  pageMessage,
  pageReadFailure,
} from "../lib/pages/pages";
import { usePageTap } from "../lib/pages/use-page-tap";
import { rpcQuery, useSave } from "../lib/query/query";

type Loaded =
  | { status: "loading" }
  | { status: "error"; error: unknown }
  | { status: "ready"; page: PageDetail; document: string };

export default function PageScreen() {
  const { pageId, widgetOpen } = useLocalSearchParams<{ pageId: string; widgetOpen?: string }>();
  return <PageReader key={pageId} pageId={pageId} widgetOpen={widgetOpen} />;
}

function PageReader({ pageId, widgetOpen }: { pageId: string; widgetOpen?: string }) {
  const router = useRouter();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const sideInsets = useSideInsets();
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const theme = useResolvedAppearance();
  // Pages paint the web palette's background; the screen around them matches it.
  const pageBackground = webTokensForAppearance(theme).background;
  const [loaded, setLoaded] = useState<Loaded>({ status: "loading" });
  const pin = useSave({
    save: async (input: { destination: "chat" | "sidebar"; pinned: boolean }, send) => {
      try {
        return await send("pages/pin", { pageId, ...input });
      } catch (error) {
        // The write may have committed before the reply was lost.
        const current = await bestEffort("check page pins", send("pages/get", { pageId }));
        if (!current) throw error;
        const checked = input.destination === "chat" ? !!current.chatPinned : current.pinned;
        if (checked !== input.pinned) throw error;
        return current;
      }
    },
    stale: [
      rpcQuery("pins/list", {}).queryKey.slice(0, -1),
      rpcQuery("pages/chatPins", {}).queryKey.slice(0, -1),
    ],
    onSaved: ({ pinned, chatPinned }) =>
      setLoaded((current) =>
        current.status === "ready"
          ? { ...current, page: { ...current.page, pinned, chatPinned } }
          : current,
      ),
    onFailed: (error) => Alert.alert(t`Could not update pin`, errorText(error, t`Try again.`)),
  });
  const page = loaded.status === "ready" ? loaded.page : undefined;
  const pinOptions = [
    ...(page && pageChat(page)
      ? [{ id: "chat" as const, title: t`In chat`, checked: !!page.chatPinned }]
      : []),
    { id: "sidebar" as const, title: t`In chat list`, checked: !!page?.pinned },
  ].map((option) => ({
    ...option,
    onPress: () => pin.run({ destination: option.id, pinned: !option.checked }),
  }));
  const [attempt, setAttempt] = useState(0);

  const topBarInset = useTopBarInset();
  const contentTop = Platform.OS === "ios" ? topBarInset : insets.top + HEADER_CONTROL_SIZE;
  const round = [styles.round, { backgroundColor: tokens.card }];
  const close = () => (router.canGoBack() ? router.back() : router.replace("/"));
  const { tappedAt, touchHandlers } = usePageTap();
  const review = () => router.push({ pathname: "/page-review", params: { pageId } });
  const share = () => router.push({ pathname: "/page-share", params: { pageId } });

  // Questions a page is still waiting on end when it reloads or closes.
  // The same end closes the page's live sources, and their stream with them: a document that
  // loads again (a theme change too) is a new WebView, so it gets a reader of its own, whose
  // pushes reach it and not the one that unmounted.
  const asking = useRef<AbortController | null>(null);
  const { prepare: offerRoutine } = usePageRoutineAction();
  const sources = useRef<ReturnType<typeof createPageSourceReader> | null>(null);
  const focusedOnce = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (focusedOnce.current) setAttempt((count) => count + 1);
      focusedOnce.current = true;
      // A screen pushed over the page ends its questions and live sources; focus reloads it.
      return () => asking.current?.abort();
    }, []),
  );
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    asking.current = controller;
    sources.current = null;
    // A tap on the page before it reloads is not one on the new page.
    tappedAt.current = null;
    setLoaded({ status: "loading" });
    const load = async () => {
      if (widgetOpen) await openWidgetSpace(pageId, controller.signal);
      controller.signal.throwIfAborted();
      return getLatestPage(pageId, { refresh: true });
    };
    void load()
      .then(async (page) => {
        const document = await pageDocument(
          currentApiBase(),
          { ...page, pageId: page.id },
          theme,
          t`This page couldn't be shown.`,
          {
            commentLabel: pageChat(page) ? t`Cite` : t`Comment`,
            reply: pageChat(page) !== null,
            ask: pageAsks(page),
            runRoutine: pageOffersRoutine(page),
            live: true,
            lists: true,
            state: page.readerState,
          },
        );
        if (!active) return;
        setLoaded({ status: "ready", page, document });
      })
      .catch((error: unknown) => {
        if (active) setLoaded({ status: "error", error });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [pageId, widgetOpen, theme, t, attempt]);

  // Recheck access on page signals without flashing a loading spinner; restart if loading or errored.
  const statusRef = useRef(loaded.status);
  statusRef.current = loaded.status;
  useEffect(() => {
    let active = true;
    const unsubscribe = chatOnScreen.subscribe(() => {
      if (statusRef.current !== "ready") {
        setAttempt((count) => count + 1);
        return;
      }
      void getLatestPage(pageId, { refresh: true }).catch((error: unknown) => {
        if (!active) return;
        const failure = pageReadFailure(error);
        if (failure === "deleted" || failure === "private") setLoaded({ status: "error", error });
      });
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [pageId, attempt]);

  const lists = usePageLists(
    page?.id === pageId ? page : undefined,
    loaded.status === "ready" ? loaded.document : undefined,
  );
  const openLink = useNativeLinkConfirm();
  const stateSaver = usePageStateSaver(pageId);
  // A page still on screen while another loads saves nothing under the new page.
  const saving =
    loaded.status === "ready" && loaded.page.id === pageId && loaded.page.readerState !== undefined;
  const [citations, setCitations] = useState<PageCitation[]>([]);
  const [editing, setEditing] = useState<PageCitation>();
  const openReply = useCallback(
    (page: PageDetail, reply: string) => {
      const chat = pageChat(page);
      if (!chat) return;
      // Into the page's chat, as on the web: back to it when it is right under the page.
      offerPageReply(chat.threadKey, { text: reply, page: { id: page.id, title: page.title } });
      const state = navigation.getState();
      const below = state?.routes[state.index - 1];
      const params = below?.params as Record<string, unknown> | undefined;
      if (`/${below?.name}` === chat.pathname && params?.[chat.key] === chat.threadKey) {
        router.back();
      } else {
        router.replace({ pathname: chat.pathname, params: { [chat.key]: chat.threadKey } });
      }
    },
    [navigation, router],
  );
  const receive = useCallback(
    (data: string, answer: (message: object) => void) => {
      const values = saving ? pageStateRequest(pageMessage(data)) : null;
      if (values) {
        stateSaver.save(values);
        return;
      }
      const allowed = pageActionAllowed(tappedAt.current, Date.now());
      const message = pageMessage(data) as { type?: unknown; text?: unknown } | null;
      const page = loaded.status === "ready" ? loaded.page : null;
      // Keys pressed in the page are not seen here, so a list change needs a tap on the page
      // since it opened rather than one just now.
      if (lists?.receive(message, tappedAt.current !== null, answer)) return;
      const source = pageSourceRequest(message);
      if (source) {
        // Reads need no tap, and only this screen's own page is read: the page names the source.
        const signal = asking.current?.signal ?? AbortSignal.abort();
        if (!page || page.id !== pageId) {
          answer(pageSourceAnswer(source.id, { error: "failed" }));
          return;
        }
        sources.current ??= createPageSourceReader(page, signal);
        // `push` carries the readings made on the server's signals, to this page alone.
        const push = (result: Parameters<typeof pageSourceAnswer>[1]) =>
          answer(pageSourceAnswer(source.id, result));
        void sources.current(source.id, push).then(push);
        return;
      }
      const ask = pageAskRequest(message);
      if (ask) {
        // A page waits on every question, so one it may not send is answered at once.
        if (!allowed || !page || !pageAsks(page)) {
          answer(pageAskAnswer(ask.id, null));
          return;
        }
        tappedAt.current = null;
        const signal = asking.current?.signal ?? AbortSignal.abort();
        void askPageBot(page, ask.text, signal).then((text) => answer(pageAskAnswer(ask.id, text)));
        return;
      }
      if (!allowed) return;
      const selection = pageSelectionRequest(message);
      if (selection && page?.id === pageId) {
        tappedAt.current = null;
        if (pageChat(page)) {
          const citation = { ...selection, page: { id: page.id, title: page.title } };
          const existing = citations.find((q) => citationKey(q) === citationKey(citation));
          if (!existing && citations.length >= MAX_REPLY_QUOTES) {
            Alert.alert(t`A reply can quote up to ${MAX_REPLY_QUOTES} passages.`);
            return;
          }
          setEditing(existing ?? citation);
          return;
        }
        offerPageComment(pageId, page.version, selection);
        router.push({ pathname: "/page-review", params: { pageId } });
        return;
      }
      const routineId = pageRoutineActionRequest(message);
      if (routineId && page?.id === pageId && pageOffersRoutine(page)) {
        tappedAt.current = null;
        const signal = asking.current?.signal;
        if (signal) void offerRoutine({ pageId, version: page.version, routineId }, signal);
        return;
      }
      const reply = message?.type === "rakazo-page:reply" ? pageReplyText(message.text) : null;
      const canReply = reply && page && pageChat(page);
      const url = pageLinkRequest(message);
      const copy = pageCopyRequest(message);
      if (!canReply && !url && !copy) return;
      // One tap, one action: anything else the page asks for after it waits for the next tap.
      tappedAt.current = null;
      if (canReply) {
        openReply(page, reply);
      } else if (url) {
        openLink(url);
      } else if (copy) {
        void Clipboard.setStringAsync(copy.text)
          .catch(() => false)
          .then((ok) => answer(pageCopyResult(copy.id, ok !== false)));
      }
    },
    [
      openLink,
      lists,
      loaded,
      citations,
      openReply,
      t,
      offerRoutine,
      pageId,
      router,
      saving,
      stateSaver,
    ],
  );

  return (
    <View style={[styles.screen, { backgroundColor: pageBackground }, sideInsets]}>
      {loaded.status === "ready" ? (
        <View style={[styles.screen, { paddingTop: contentTop }]} {...touchHandlers}>
          <SandboxedHtmlPreview
            html={loaded.document}
            background={pageBackground}
            onMessage={receive}
          />
        </View>
      ) : loaded.status === "error" ? (
        <View style={styles.center}>
          <PageLoadFailure
            error={loaded.error}
            fallback={t`Could not load this page.`}
            gone={
              pageReadFailure(loaded.error) === "private"
                ? t`This page isn't shared with you`
                : t`This page isn't available`
            }
            onRetry={() => setAttempt((count) => count + 1)}
          />
        </View>
      ) : (
        <View style={styles.center}>
          <ActivityIndicator color={tokens.mutedForeground} />
        </View>
      )}
      {saving && stateSaver.failed ? (
        <Text
          accessibilityRole="alert"
          style={[
            styles.saveFailed,
            {
              top: contentTop + 10,
              color: tokens.destructive,
              backgroundColor: pageBackground,
            },
          ]}
        >
          {t`Your changes aren't saved. Check your connection.`}
        </Text>
      ) : null}
      {loaded.status === "ready" && loaded.page.id === pageId && citations.length > 0 ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingHorizontal: 12,
            paddingBottom: insets.bottom + 8,
          }}
        >
          <ScrollView horizontal style={{ flex: 1 }} contentContainerStyle={{ gap: 8 }}>
            {citations.map((q) => (
              <View
                key={citationKey(q)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  backgroundColor: tokens.card,
                  borderRadius: 12,
                  paddingStart: 10,
                }}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t`Edit citation: ${q.text}`}
                  onPress={() => setEditing(q)}
                >
                  <Text numberOfLines={1} style={{ maxWidth: 160, color: tokens.foreground }}>
                    {q.comment?.trim() || q.text}
                  </Text>
                </Pressable>
                <ReplyDismissButton
                  onPress={() => setCitations(citations.filter((item) => item !== q))}
                />
              </View>
            ))}
          </ScrollView>
          <NativeActionButton
            label={t`Open conversation`}
            size="compact"
            onPress={() => {
              openReply(loaded.page, pageCitationText(citations, pageId));
              setCitations([]);
            }}
          />
        </View>
      ) : null}
      {editing && editing.page.id === pageId ? (
        <QuoteSheet
          editing={editing}
          onCancel={() => setEditing(undefined)}
          onQuote={(_, comment) => {
            const next = { ...editing, comment };
            setCitations(
              citations.includes(editing)
                ? citations.map((q) => (q === editing ? next : q))
                : [...citations, next],
            );
            setEditing(undefined);
          }}
        />
      ) : null}
      {Platform.OS === "ios" ? (
        <>
          <Stack.Toolbar placement="left">
            <Stack.Toolbar.Button icon="xmark" accessibilityLabel={t`Close`} onPress={close} />
          </Stack.Toolbar>
          {loaded.status === "ready" ? (
            <PageActions
              pinOptions={pinOptions}
              pinPending={pin.pending}
              page={loaded.page}
              review={review}
              share={share}
            />
          ) : null}
        </>
      ) : (
        <View
          pointerEvents="box-none"
          style={[styles.controls, { top: insets.top + 6 }, sideInsets]}
        >
          <NativeActionButton
            accessibilityLabel={t`Close`}
            icon={{ ios: "xmark", android: "close", size: 20 }}
            prominence="secondary"
            style={round}
            onPress={close}
          />
          {loaded.status === "ready" ? (
            <View style={styles.actions}>
              {loaded.page.isOwner !== false ? (
                <PagePinMenu options={pinOptions} pending={pin.pending} />
              ) : null}
              <NativeActionButton
                accessibilityLabel={t`Review page`}
                icon={{ ios: "bubble", android: "chatbubble-outline", size: 20 }}
                prominence="secondary"
                style={round}
                onPress={review}
              />
              {loaded.page.isOwner !== false ? (
                <NativeActionButton
                  accessibilityLabel={t`Share`}
                  icon={{ ios: "square.and.arrow.up", android: "share-outline", size: 20 }}
                  prominence="secondary"
                  style={round}
                  onPress={share}
                />
              ) : null}
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}

function PageActions({
  pinOptions,
  pinPending,
  page,
  review,
  share,
}: {
  pinOptions: PagePinMenuProps["options"];
  pinPending: boolean;
  page: PageDetail;
  review: () => void;
  share: () => void;
}) {
  const { t } = useLingui();
  const isOwner = page.isOwner !== false;
  const widget = usePageWidgetAction(page);
  return (
    <Stack.Toolbar placement="right">
      {isOwner && widget ? <Stack.Toolbar.Button icon="rectangle.grid.2x2" {...widget} /> : null}
      {isOwner ? (
        <Stack.Toolbar.View>
          <PagePinMenu options={pinOptions} pending={pinPending} />
        </Stack.Toolbar.View>
      ) : null}
      <Stack.Toolbar.Button icon="bubble" accessibilityLabel={t`Review page`} onPress={review} />
      {isOwner ? (
        <Stack.Toolbar.Button
          icon="square.and.arrow.up"
          accessibilityLabel={t`Share`}
          onPress={share}
        />
      ) : null}
    </Stack.Toolbar>
  );
}

/** A page that uses askBot and has a chat to ask in; an older server may not say what it uses. */
function pageAsks(page: PageDetail): boolean {
  return pageChat(page) !== null && page.abilities?.includes("ask") === true;
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24 },
  controls: {
    position: "absolute",
    left: 12,
    right: 12,
    flexDirection: "row",
    justifyContent: "space-between",
  },
  actions: { flexDirection: "row", gap: 8 },
  saveFailed: {
    position: "absolute",
    alignSelf: "center",
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: 12,
    overflow: "hidden",
    textAlign: "center",
    fontSize: 13,
  },
  round: {
    width: HEADER_CONTROL_SIZE,
    minHeight: HEADER_CONTROL_SIZE,
    borderRadius: HEADER_CONTROL_SIZE / 2,
    paddingHorizontal: 0,
    paddingVertical: 0,
  },
});
