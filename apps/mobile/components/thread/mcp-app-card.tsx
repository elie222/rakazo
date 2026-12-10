import { useTimeout } from "@rakazo/chat-ui/hooks";
import { useNativeLinkConfirm } from "@rakazo/chat-ui/native";
import type { MessageBlock } from "@rakazo/contracts";
import { MCP_APP_MIME_TYPE } from "@rakazo/contracts";
import {
  createMcpAppHost,
  mcpAppCardHeight,
  mcpAppCsp,
  mcpAppDocument,
  mcpAppShellDocument,
} from "@rakazo/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { currentApiBase } from "../../lib/api/api";
import type { MobileArtifactTarget } from "../../lib/artifacts/artifact-open";
import { textMobileArtifact } from "../../lib/artifacts/artifact-open";
import { offerComposerText } from "../../lib/composer/composer-offer";
import { useUiLocale } from "../../lib/i18n/i18n";
import { useMobileTokens, useResolvedAppearance } from "../../lib/native/native";
import { pageActionAllowed, pageMessage, pageTapStart } from "../../lib/pages/pages";
import { useSave } from "../../lib/query/query";
import { SandboxedHtmlPreview } from "../media/sandboxed-html-preview";

type AppBlock = Extract<MessageBlock, { kind: "app" }>;

const MIN_HEIGHT = 80;
const MAX_HEIGHT = 560;
/** An app that has not started by then is not shown; the bot's reply stands without it. */
const START_TIMEOUT_MS = 15_000;
/** Past the server's own bound on a card's tool call. */
const CALL_TIMEOUT_MS = 70_000;

type ToolCall = {
  name: string;
  args: Record<string, unknown>;
  gesture: boolean;
  settle: (result: Promise<Record<string, unknown>>) => void;
};

function apiHost(): string[] {
  try {
    return [new URL(currentApiBase()).hostname];
  } catch {
    return [];
  }
}

/**
 * An MCP server's app for one tool call, as on the web: the shared shell runs it in an
 * opaque-origin frame inside a WebView with no cookies, storage or navigation, reaching only the
 * domains it declared that this app allows. A link, a message for the composer or a tool call that
 * changes things on its own server needs a tap on the card first, which the page inside cannot
 * fake.
 */
export function McpAppCard({
  block,
  messageId,
  target,
}: {
  block: AppBlock;
  messageId: string;
  target: MobileArtifactTarget;
}) {
  const tokens = useMobileTokens();
  const theme = useResolvedAppearance();
  const locale = useUiLocale();
  const openLink = useNativeLinkConfirm();
  const [html, setHtml] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [started, setStarted] = useState(false);
  const [height, setHeight] = useState(0);
  const [empty, setEmpty] = useState(false);
  const tapStart = useRef<ReturnType<typeof pageTapStart>>(null);
  const tappedAt = useRef<number | null>(null);
  const answer = useRef<((message: object) => void) | null>(null);
  const threadKey = "botId" in target ? target.botId : target.groupId;
  // The card's calls go one after another: a status check and a tap can overlap. One save drains
  // the queue, and a call queued while it runs is picked up before it ends.
  const queued = useRef<ToolCall[]>([]);
  const calls = useSave({
    save: async (_none, send) => {
      for (let next = queued.current.shift(); next; next = queued.current.shift()) {
        const { name, args, gesture, settle } = next;
        const result = send(
          "threads/callAppTool",
          { ...target, messageId, artifactId: block.artifactId, name, arguments: args, gesture },
          { timeoutMs: CALL_TIMEOUT_MS },
        );
        settle(result);
        await Promise.allSettled([result]);
      }
    },
  });
  const callsRef = useRef(calls);
  callsRef.current = calls;
  // A card that has gone, or whose renderer failed, starts nothing it queued; a call already sent
  // still finishes.
  useEffect(() => {
    const drop = () => {
      for (const { settle } of queued.current.splice(0))
        settle(Promise.reject(new Error("The card was closed")));
    };
    if (failed) drop();
    return drop;
  }, [failed]);

  useEffect(() => {
    let active = true;
    void textMobileArtifact(target, block.artifactId, MCP_APP_MIME_TYPE)
      .then((text) => active && setHtml(text))
      .catch(() => active && setFailed(true));
    return () => {
      active = false;
    };
    // The artifact is immutable; the target only names where it is read from.
  }, [block.artifactId]);

  useTimeout(() => setFailed(true), !html || started || failed ? null : START_TIMEOUT_MS, html);

  const excludeHosts = useMemo(apiHost, []);
  // A refetched message is a new object with the same values; the app's session must outlive it.
  const cspKey = JSON.stringify(block.csp ?? {});
  const csp = useMemo(() => mcpAppCsp(JSON.parse(cspKey), excludeHosts), [cspKey, excludeHosts]);
  const latest = useRef(block);
  latest.current = block;
  const shell = useMemo(
    () => (html === null ? null : mcpAppShellDocument(mcpAppDocument(html, csp, excludeHosts))),
    [html, csp, excludeHosts],
  );
  const host = useMemo(
    () =>
      createMcpAppHost({
        input: latest.current.toolArguments,
        result: latest.current.toolResult,
        hostContext: {
          theme,
          displayMode: "inline",
          availableDisplayModes: ["inline"],
          containerDimensions: { maxHeight: MAX_HEIGHT },
          locale,
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          platform: "mobile",
          deviceCapabilities: { touch: true, hover: false },
        },
        csp,
        send: (message) => answer.current?.({ type: "rakazo-app:host", message }),
        // One tap, one action.
        allowAction: () => {
          if (!pageActionAllowed(tappedAt.current, Date.now())) return false;
          tappedAt.current = null;
          return true;
        },
        openLink,
        offerMessage: (text) => offerComposerText(threadKey, text),
        callTool: latest.current.serverId
          ? (name, args, gesture) =>
              new Promise((resolve) => {
                queued.current.push({ name, args, gesture, settle: resolve });
                callsRef.current.run();
              })
          : undefined,
        // An app with nothing to show asks for no height: its card folds away but keeps running,
        // in case the app grows again.
        onHeight: (next) => {
          const shown = mcpAppCardHeight(next, MIN_HEIGHT, MAX_HEIGHT);
          setEmpty(shown === null);
          if (shown !== null) setHeight(shown);
        },
      }),
    // A new session only for a new document; theme changes reach it as context updates.
    [shell],
  );
  // A running view hears about later changes instead of restarting.
  useEffect(() => host.updateContext({ theme, locale }), [host, theme, locale]);
  useEffect(() => () => host.teardown(), [host]);

  if (failed) return null;
  const bordered = block.prefersBorder !== false;
  return (
    <View
      style={[styles.card, empty && styles.empty]}
      accessibilityElementsHidden={empty}
      importantForAccessibility={empty ? "no-hide-descendants" : "auto"}
      testID="mcp-app"
    >
      <Text style={[styles.server, { color: tokens.mutedForeground }]} numberOfLines={1}>
        {block.server}
      </Text>
      <View
        style={[
          styles.frame,
          { height: started && height ? height : MIN_HEIGHT * 2 },
          bordered && { borderColor: tokens.border, backgroundColor: tokens.card, borderWidth: 1 },
        ]}
        onTouchStart={({ nativeEvent }) => {
          const { pageX, pageY, touches } = nativeEvent;
          tapStart.current = touches.length === 1 ? { pageX, pageY } : null;
        }}
        onTouchMove={({ nativeEvent }) => {
          tapStart.current = pageTapStart(tapStart.current, nativeEvent);
        }}
        onTouchEnd={({ nativeEvent }) => {
          if (pageTapStart(tapStart.current, nativeEvent)) tappedAt.current = Date.now();
        }}
        onTouchCancel={() => {
          tapStart.current = null;
        }}
      >
        {shell ? (
          <SandboxedHtmlPreview
            html={shell}
            appShell
            background="transparent"
            scrollEnabled={false}
            onFailure={() => setFailed(true)}
            onMessage={(data, reply) => {
              answer.current = reply;
              const envelope = pageMessage(data) as { type?: unknown; message?: unknown } | null;
              if (envelope?.type !== "rakazo-app:view") return;
              if ((envelope.message as { method?: unknown })?.method === "ui/initialize") {
                setStarted(true);
              }
              host.receive(envelope.message);
            }}
          />
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { width: "100%", gap: 6 },
  empty: { height: 0, overflow: "hidden" },
  server: { fontSize: 12, paddingHorizontal: 4 },
  frame: { overflow: "hidden", borderRadius: 20 },
});
