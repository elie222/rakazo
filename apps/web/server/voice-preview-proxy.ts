import type { ClientRequest, IncomingMessage } from "node:http";
import { isLoopbackAddress, isLoopbackHost } from "@rakazo/contracts/network-host";
import type { ProxyOptions } from "vite";

export function voicePreviewTarget(value: string | undefined): URL | undefined {
  if (!value?.trim()) return undefined;
  const target = URL.parse(value.trim());
  if (
    target?.protocol !== "http:" ||
    target.hostname !== "127.0.0.1" ||
    target.href !== `${target.origin}/`
  ) {
    throw new Error("RAKAZO_LIVE_VOICE_URL must be an HTTP origin on 127.0.0.1.");
  }
  return target;
}

function localBrowserOrigin(req: IncomingMessage): string | undefined {
  const host = req.headers.host;
  const url = URL.parse(`http://${host ?? ""}`);
  if (
    !url ||
    url.host !== host ||
    !isLoopbackHost(url.hostname) ||
    !isLoopbackAddress(req.socket.remoteAddress ?? "") ||
    Number(url.port || 80) !== req.socket.localPort
  ) {
    return undefined;
  }
  return url.origin;
}

export function voicePreviewProxy(target: URL): Record<string, ProxyOptions> {
  function anonymousRequest(request: ClientRequest) {
    request.setHeader("origin", target.origin);
    request.removeHeader("cookie");
    request.removeHeader("authorization");
    request.removeHeader("x-rakazo-live-app-origin");
  }

  const common = {
    target: target.origin,
    changeOrigin: true,
  };
  return {
    "^/api/live-voice/socket$": {
      ...common,
      ws: true,
      bypass: (req) => {
        const origin = localBrowserOrigin(req);
        if (
          !origin ||
          req.headers.origin !== origin ||
          req.headers.upgrade?.toLowerCase() !== "websocket"
        ) {
          return false;
        }
      },
      configure: (proxy) => {
        proxy.on("proxyReqWs", (request, source) => {
          const origin = localBrowserOrigin(source);
          if (!origin || origin !== source.headers.origin) {
            anonymousRequest(request);
            return;
          }
          request.setHeader("origin", target.origin);
          request.setHeader("x-rakazo-live-app-origin", origin);
          request.removeHeader("authorization");
        });
      },
    },
    "^/api/live-voice/providers$": {
      ...common,
      bypass: (req) => {
        if (req.method !== "GET") return false;
        const origin = localBrowserOrigin(req);
        if (!origin) return false;
        const site = req.headers["sec-fetch-site"];
        // Browsers omit Origin from a same-origin GET.
        if (req.headers.origin === undefined) {
          return site === "same-origin" || site === "none" ? undefined : false;
        }
        if (req.headers.origin !== origin || (site !== undefined && site !== "same-origin")) {
          return false;
        }
      },
      configure: (proxy) => {
        proxy.on("proxyReq", anonymousRequest);
      },
    },
  };
}
