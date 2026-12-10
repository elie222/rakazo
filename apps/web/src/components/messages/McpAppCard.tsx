import { useLingui } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import { useExternalLinkOpener } from "@rakazo/chat-ui/web";
import type { MessageBlock } from "@rakazo/contracts";
import { MCP_APP_VIEWER_PATH } from "@rakazo/contracts/content-security-policy";
import {
  composerDraftKey,
  createMcpAppHost,
  mcpAppCardHeight,
  mcpAppCsp,
  mcpAppDocument,
} from "@rakazo/core";
import { cn } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { offerComposerText } from "../../lib/composer/composer-draft";
import type { ArtifactTarget } from "../../lib/pages/artifact-open";
import { fetchArtifactBytes } from "../../lib/pages/artifact-open";
import { useAppTheme, useMedia } from "../../lib/pages/pages";
import { rpc } from "../../lib/query/rpc";
import { useEventListener } from "../../lib/use-event-listener";
import { BuiCard } from "../ai/primitives";

type AppBlock = Extract<MessageBlock, { kind: "app" }>;

const MIN_HEIGHT = 80;
export const MCP_APP_MAX_HEIGHT = 640;
/** An app that has not started by then is not shown; the bot's reply stands without it. */
const START_TIMEOUT_MS = 15_000;

async function fetchAppHtml(target: ArtifactTarget, artifactId: string): Promise<string> {
  return new TextDecoder().decode(await fetchArtifactBytes(target, artifactId));
}

/**
 * An MCP server's app for one tool call, drawn in the sandboxed shell at MCP_APP_VIEWER_PATH:
 * opaque origin, no app cookies or storage, and only the domains it declared that this host
 * allows. It gets the call's arguments and result. Right after the person clicked or typed in it,
 * it can open a link (through the usual confirm) or put text in the composer. It can call a tool on
 * its own server, which the server checks: one that changes things only after a click. It can also
 * tell the bot about itself at any time, which the bot's follow-up of such a call reads.
 */
export function McpAppCard({
  block,
  messageId,
  target,
}: {
  block: AppBlock;
  messageId: string;
  target: ArtifactTarget;
}) {
  const { i18n } = useLingui();
  const theme = useAppTheme();
  const touch = useMedia("(pointer: coarse)");
  const { open, dialog } = useExternalLinkOpener();
  const frame = useRef<HTMLIFrameElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [height, setHeight] = useState(0);
  const [empty, setEmpty] = useState(false);
  const [started, setStarted] = useState(false);
  const [failed, setFailed] = useState(false);
  const html = useQuery({
    queryKey: ["mcp-app-html", block.artifactId],
    queryFn: () => fetchAppHtml(target, block.artifactId),
    enabled: near,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const excludeHosts = useMemo(() => [window.location.hostname], []);
  // A refetched message is a new object with the same values; the app's session must outlive it.
  const cspKey = JSON.stringify(block.csp ?? {});
  const csp = useMemo(() => mcpAppCsp(JSON.parse(cspKey), excludeHosts), [cspKey, excludeHosts]);
  const latest = useRef(block);
  latest.current = block;
  const appDocument = useMemo(
    () => (html.data === undefined ? null : mcpAppDocument(html.data, csp, excludeHosts)),
    [html.data, csp, excludeHosts],
  );
  const hostContext = useMemo(
    () => ({
      theme,
      displayMode: "inline",
      availableDisplayModes: ["inline"],
      containerDimensions: { maxHeight: MCP_APP_MAX_HEIGHT },
      locale: i18n.locale,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      platform: "web",
      deviceCapabilities: { touch, hover: !touch },
    }),
    [theme, i18n.locale, touch],
  );
  // The view's session lasts as long as its document; these change without restarting it.
  const contextRef = useRef(hostContext);
  contextRef.current = hostContext;
  const openRef = useRef(open);
  openRef.current = open;
  const draftKey = useRef(composerDraftKey(target));
  draftKey.current = composerDraftKey(target);
  const callTarget = useRef({ ...target, messageId, artifactId: block.artifactId });
  callTarget.current = { ...target, messageId, artifactId: block.artifactId };

  // Drawn only near the screen: a long chat of apps should not run them all at once.
  useEffect(() => {
    const element = box.current;
    if (!element || typeof IntersectionObserver === "undefined") {
      setNear(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setNear(true);
          observer.disconnect();
        }
      },
      { rootMargin: "480px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const host = useMemo(() => {
    if (!appDocument) return null;
    const usedGesture = { current: null as string | null, latest: null as string | null };
    const created = createMcpAppHost({
      input: latest.current.toolArguments,
      result: latest.current.toolResult,
      hostContext: contextRef.current,
      csp,
      send: (message) =>
        frame.current?.contentWindow?.postMessage({ type: "rakazo-app:host", message }, "*"),
      // One action per click or key, and only while this frame still holds the focus.
      allowAction: () => {
        const gesture = usedGesture.latest;
        if (!gesture || gesture === usedGesture.current) return false;
        if (document.activeElement !== frame.current) return false;
        usedGesture.current = gesture;
        return true;
      },
      openLink: (url) => openRef.current(url),
      offerMessage: (text) => offerComposerText(draftKey.current, text),
      callTool: latest.current.serverId
        ? (name, args, gesture) =>
            rpc.threads.callAppTool({ ...callTarget.current, name, arguments: args, gesture })
        : undefined,
      updateModelContext: async (context) => {
        await rpc.threads.updateAppContext({ ...callTarget.current, context });
      },
      // An app with nothing to show asks for no height: its card folds away but keeps running, in
      // case the app grows again.
      onHeight: (next) => {
        const shown = mcpAppCardHeight(next, MIN_HEIGHT, MCP_APP_MAX_HEIGHT);
        setEmpty(shown === null);
        if (shown !== null) setHeight(shown);
      },
    });
    return { ...created, usedGesture };
  }, [appDocument, csp]);

  useEventListener(host ? window : null, "message", (event) => {
    if (!host || event.source !== frame.current?.contentWindow) return;
    const data = event.data as { type?: unknown; message?: unknown; gesture?: unknown };
    if (data?.type !== "rakazo-app:view") return;
    host.usedGesture.latest = typeof data.gesture === "string" ? data.gesture : null;
    const message = data.message as { method?: unknown };
    if (message?.method === "ui/initialize") setStarted(true);
    host.receive(data.message);
  });
  useEffect(() => (host ? () => host.teardown() : undefined), [host]);

  // A running view hears about later changes instead of restarting.
  useEffect(
    () =>
      host?.updateContext({
        theme: hostContext.theme,
        locale: hostContext.locale,
        deviceCapabilities: hostContext.deviceCapabilities,
      }),
    [host, hostContext],
  );

  useTimeout(() => setFailed(true), !appDocument || started ? null : START_TIMEOUT_MS, appDocument);

  if (html.isError || failed) return null;
  const bordered = block.prefersBorder !== false;
  return (
    <div
      ref={box}
      className={cn("w-[552px] max-w-full", empty && "h-0 overflow-hidden")}
      inert={empty}
      data-testid="mcp-app"
    >
      <div className="mb-1.5 px-1 text-label text-muted-foreground" dir="auto">
        {block.server}
      </div>
      <BuiCard
        className={cn(
          "overflow-hidden",
          bordered ? "border border-border" : "rounded-none bg-transparent",
        )}
      >
        {appDocument ? (
          <iframe
            ref={frame}
            title={block.server}
            src={MCP_APP_VIEWER_PATH}
            sandbox="allow-scripts allow-forms"
            referrerPolicy="no-referrer"
            onLoad={() =>
              frame.current?.contentWindow?.postMessage(
                { type: "rakazo-app:load", ...appDocument },
                "*",
              )
            }
            style={{ height: started && height ? height : MIN_HEIGHT * 2 }}
            // The shell declares no colour scheme; matching it keeps the frame see-through.
            className="block w-full border-0 [color-scheme:light]"
          />
        ) : (
          <div style={{ height: MIN_HEIGHT * 2 }} />
        )}
      </BuiCard>
      {dialog}
    </div>
  );
}
