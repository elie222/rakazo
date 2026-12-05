import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { basename, extname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { doubaoLiveProvider } from "../../../packages/adapters/src/providers/voice/doubao-live/doubao-live.mjs";
import { qwenLiveProvider } from "../../../packages/adapters/src/providers/voice/qwen-live/qwen-live.mjs";
import { connectQwenRealtimeAsr } from "../../../packages/adapters/src/providers/voice/qwen-realtime-asr/qwen-realtime-asr.mjs";
import { siliconflowLiveProvider } from "../../../packages/adapters/src/providers/voice/siliconflow-live/siliconflow-live.mjs";
import {
  publicLiveVoiceProvider,
  readLiveVoiceConfig,
} from "../../../packages/adapters/src/voice/live-voice-provider.mjs";
import { createLiveVoiceTasks } from "./live-voice-tasks.mjs";

const require = createRequire(import.meta.url);
const { WebSocket, WebSocketServer } = require("ws");
const STATIC_ROOT = fileURLToPath(new URL("../public/live-voice/", import.meta.url));
const PAGE_PATH = "/live-voice/";
const SOCKET_PATH = "/api/live-voice/socket";
const PROVIDERS_PATH = "/api/live-voice/providers";
export const HOSTED_VOICE_SOCKET_PATH = "/live-voice/socket";
const HOSTED_PROVIDERS_PATH = "/live-voice/providers";
const DOWNLINK_LIMIT_BYTES = 64 * 1024;
const AUDIO_BURST_GAP_MS = 250;
const MIME = new Map([
  [".css", "text/css; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
]);
const qwenRecognition = { field: "recognition", equals: "qwen" };
const siliconflowPreviewProvider = {
  ...siliconflowLiveProvider,
  fields: [
    ...siliconflowLiveProvider.fields.map((field) =>
      field.id === "apiKey" ? { ...field, label: "硅基流动 API Key" } : field,
    ),
    {
      id: "recognition",
      label: "语音识别",
      type: "select",
      default: "recording",
      options: [
        { value: "recording", label: "硅基流动 · 整段识别" },
        { value: "qwen", label: "百炼千问 · 实时识别" },
      ],
    },
    {
      id: "recognitionRegion",
      label: "识别地域",
      type: "select",
      default: "cn-beijing",
      options: [
        { value: "cn-beijing", label: "北京" },
        { value: "ap-southeast-1", label: "新加坡" },
      ],
      required: true,
      visibleWhen: qwenRecognition,
    },
    {
      id: "recognitionWorkspaceId",
      label: "百炼业务空间 ID",
      type: "text",
      required: true,
      visibleWhen: qwenRecognition,
    },
    {
      id: "recognitionApiKey",
      label: "百炼 API Key",
      type: "password",
      required: true,
      visibleWhen: qwenRecognition,
    },
  ],
  audioRecipients: [{ label: "百炼千问", when: qwenRecognition }],
  defaultConfig(env) {
    return {
      ...siliconflowLiveProvider.defaultConfig(env),
      recognitionRegion: env.DASHSCOPE_REGION,
      recognitionWorkspaceId: env.DASHSCOPE_WORKSPACE_ID,
      recognitionApiKey: env.DASHSCOPE_API_KEY,
    };
  },
  validate(config) {
    if (config.recognition === "qwen") {
      qwenLiveProvider.validate({ workspaceId: config.recognitionWorkspaceId });
    }
  },
  connect(WebSocket, config, handlers, options) {
    const connectRecognition =
      config.recognition === "qwen"
        ? (recognitionHandlers) =>
            connectQwenRealtimeAsr(
              WebSocket,
              {
                region: config.recognitionRegion,
                workspaceId: config.recognitionWorkspaceId,
                apiKey: config.recognitionApiKey,
              },
              recognitionHandlers,
            )
        : undefined;
    return siliconflowLiveProvider.connect(WebSocket, config, handlers, {
      ...options,
      connectRecognition,
    });
  },
};
const localProviders = [qwenLiveProvider, doubaoLiveProvider, siliconflowPreviewProvider];

function browserOrigin(request) {
  const port = request.socket.localPort;
  const host = request.headers.host;
  if (host === `127.0.0.1:${port}` || host === `localhost:${port}`) return `http://${host}`;
}

function sendProviderCatalog(request, response, catalog) {
  response
    .writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    })
    .end(request.method === "GET" ? catalog : undefined);
}

async function servePage(request, response, catalog) {
  const path = request.url?.split("?")[0];
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" }).end();
    return;
  }
  if (path === PROVIDERS_PATH) {
    const origin = browserOrigin(request);
    const site = request.headers["sec-fetch-site"];
    if (
      !origin ||
      (request.headers.origin !== undefined && request.headers.origin !== origin) ||
      (site !== undefined && site !== "same-origin" && site !== "none")
    ) {
      response.writeHead(403).end();
      return;
    }
    sendProviderCatalog(request, response, catalog);
    return;
  }
  if (
    path === "/" ||
    path === "/live-voice" ||
    ["/qwen-live", "/qwen-live/", "/qwen-live/index.html"].includes(path)
  ) {
    response.writeHead(302, { Location: PAGE_PATH }).end();
    return;
  }
  const filename = path === PAGE_PATH ? "index.html" : path?.slice(PAGE_PATH.length);
  const type = filename && MIME.get(extname(filename));
  if (
    !path?.startsWith(PAGE_PATH) ||
    !type ||
    !/^[\w.-]+$/.test(filename) ||
    basename(filename) !== filename
  ) {
    response.writeHead(404).end();
    return;
  }
  try {
    const body = await readFile(join(STATIC_ROOT, filename));
    response
      .writeHead(200, {
        "Cache-Control": "no-store",
        "Content-Type": type,
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      })
      .end(request.method === "GET" ? body : undefined);
  } catch (error) {
    response.writeHead(error.code === "ENOENT" ? 404 : 500).end();
  }
}

function readStart(message, providers, env) {
  const start = JSON.parse(message.toString());
  if (start?.type !== "start") throw new Error("请重新开始通话。");
  const provider = providers.get(start.provider);
  if (!provider) throw new Error("请选择可用的语音服务。");
  const { botId, spaceId } = start;
  const ident = /^[\w-]{1,128}$/u;
  if (
    (botId !== undefined || spaceId !== undefined) &&
    (typeof botId !== "string" ||
      typeof spaceId !== "string" ||
      !ident.test(botId) ||
      !ident.test(spaceId))
  ) {
    throw new Error("无法确定当前助手，请从 Rakazo 聊天重新打开通话。");
  }
  const target = botId ? { botId, spaceId } : undefined;
  return { provider, config: readLiveVoiceConfig(provider, start.config, env), target };
}

function relayVoice(browser, providers, env, botContext) {
  let session;
  let tasks;
  let starting = false;
  let alive = true;
  let ready = false;
  let closing = false;
  let lastAudio = -Infinity;
  let downlinkOverloaded = false;
  const call = new AbortController();
  const readyTimer = setTimeout(() => fail("通话连接超时。请检查网络和语音服务配置。"), 18_000);
  const heartbeat = setInterval(() => {
    if (!alive) {
      browser.terminate();
      return;
    }
    if (browser.readyState !== WebSocket.OPEN) return;
    alive = false;
    browser.ping();
  }, 10_000);
  heartbeat.unref();

  function send(event) {
    if (browser.readyState === WebSocket.OPEN) browser.send(JSON.stringify(event));
  }

  function play(bytes) {
    if (!ready || closing || browser.readyState !== WebSocket.OPEN) return;
    const now = performance.now();
    if (now - lastAudio >= AUDIO_BURST_GAP_MS) downlinkOverloaded = false;
    lastAudio = now;
    if (downlinkOverloaded) return;
    if (browser.bufferedAmount + bytes.length > DOWNLINK_LIMIT_BYTES) {
      downlinkOverloaded = true;
      send({ type: "audio-overload" });
      return;
    }
    browser.send(bytes, { binary: true });
  }

  function fail(message) {
    if (closing) return;
    closing = true;
    send({ type: "error", message });
    call.abort();
    tasks?.close();
    browser.close(1011, "Voice unavailable");
    session?.close();
  }

  async function startCall(message) {
    let credentials;
    try {
      credentials = readStart(message, providers, env);
    } catch (error) {
      fail(error instanceof SyntaxError ? "无法读取通话配置。" : error.message);
      return;
    }
    if (botContext.hosted && !credentials.target) {
      fail("请从已登录的 Rakazo 助手聊天打开通话。");
      return;
    }
    if (credentials.target) {
      if (!botContext.appOrigin || !botContext.cookie) {
        fail("请从已登录的 Rakazo 助手聊天打开通话，才能把任务交给助手。");
        return;
      }
      let bot;
      try {
        bot = await botContext.createBot({
          apiOrigin: botContext.apiOrigin,
          cookie: botContext.cookie,
          ...(botContext.hosted ? { hosted: true } : {}),
          ...credentials.target,
        });
        await bot.authorize(call.signal);
      } catch {
        fail("无法连接当前 Rakazo 助手。请检查登录状态、空间和本地 API。");
        return;
      }
      if (closing) return;
      tasks = createLiveVoiceTasks(bot, {
        deliver(result) {
          if (!session?.deliverTaskResult) throw new Error("Voice task delivery unavailable");
          return session.deliverTaskResult(result);
        },
        discard(id) {
          session?.discardTask?.(id);
        },
        status(status, message) {
          send({ type: "task", status, message });
        },
      });
    }
    try {
      session = credentials.provider.connect(
        WebSocket,
        credentials.config,
        {
          ready() {
            if (closing) return;
            ready = true;
            clearTimeout(readyTimer);
            send({ type: "ready" });
          },
          audio: play,
          transcript(transcript) {
            send({ type: "transcript", ...transcript });
          },
          interrupt() {
            downlinkOverloaded = false;
            lastAudio = -Infinity;
            send({ type: "interrupt" });
          },
          task(task) {
            tasks?.request(task);
          },
          error: fail,
          closed() {
            fail("语音连接已结束。你可以重新开始通话。");
          },
        },
        { botTasks: Boolean(tasks) },
      );
      if (closing) session.close();
    } catch {
      fail("无法建立语音会话。请检查所选服务商的配置。");
    }
  }

  browser.on("pong", () => {
    alive = true;
  });
  browser.on("message", (message, isBinary) => {
    if (closing) return;
    if (isBinary) {
      if (ready && message.length === 640) {
        tasks?.pushAudio(message);
        session?.pushAudio(message);
      }
      return;
    }
    if (starting) return;
    starting = true;
    void startCall(message);
  });
  browser.on("error", () => browser.terminate());
  browser.once("close", () => {
    closing = true;
    call.abort();
    tasks?.close();
    clearTimeout(readyTimer);
    clearInterval(heartbeat);
    session?.close();
  });
}

async function openRakazoBot(config) {
  const { createLiveVoiceBot } = await import("./live-voice-bot.mjs");
  return createLiveVoiceBot(config);
}

function forwardedAppOrigin(request, origin) {
  const header = request.headers["x-rakazo-live-app-origin"];
  if (typeof header !== "string") return undefined;
  const app = URL.parse(header);
  if (app?.protocol !== "http:" || app.origin !== header || app.origin === origin) return undefined;
  return ["127.0.0.1", "localhost", "[::1]"].includes(app.hostname) ? app.origin : undefined;
}

export function createVoicePreview({
  providers = localProviders,
  env = process.env,
  createBot = openRakazoBot,
  apiOrigin = env.API_PROXY_TARGET || "http://127.0.0.1:3100",
} = {}) {
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  const catalog = JSON.stringify({
    providers: providers.map((provider) => publicLiveVoiceProvider(provider, env)),
  });
  const server = createServer((request, response) => servePage(request, response, catalog));
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 8192 });
  server.on("upgrade", (request, socket, head) => {
    const origin = browserOrigin(request);
    if (request.url !== SOCKET_PATH || !origin || request.headers.origin !== origin) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const appOrigin = forwardedAppOrigin(request, origin);
    const cookie = appOrigin ? request.headers.cookie : undefined;
    sockets.handleUpgrade(request, socket, head, (browser) =>
      relayVoice(browser, byId, env, { appOrigin, apiOrigin, cookie, createBot }),
    );
  });
  return server;
}

export function createHostedVoicePreview({
  origin,
  apiOrigin,
  createBot = openRakazoBot,
  providers = localProviders,
}) {
  const website = typeof origin === "string" ? URL.parse(origin) : null;
  if (website?.protocol !== "https:" || website.href !== `${website.origin}/`) {
    throw new Error("Hosted live voice requires an HTTPS origin.");
  }

  // Hosted calls always supply their own keys. Local preview defaults are operator credentials.
  const env = {};
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  const catalog = JSON.stringify({
    providers: providers.map((provider) => publicLiveVoiceProvider(provider, env)),
  });
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 8192 });

  function sameOrigin(request, allowOriginless) {
    const { host, origin: source, "sec-fetch-site": site } = request.headers;
    if (host?.toLowerCase() !== website.host || (site !== undefined && site !== "same-origin")) {
      return false;
    }
    return (
      source === website.origin ||
      (allowOriginless && source === undefined && site === "same-origin")
    );
  }

  function handleUpgrade(request, socket, head) {
    if (request.url !== HOSTED_VOICE_SOCKET_PATH) return;
    const { cookie } = request.headers;
    if (!sameOrigin(request, false) || !cookie?.trim()) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    sockets.handleUpgrade(request, socket, head, (browser) =>
      relayVoice(browser, byId, env, {
        appOrigin: website.origin,
        apiOrigin,
        cookie,
        createBot,
        hosted: true,
      }),
    );
  }

  return {
    middleware(request, response, next) {
      if (request.url?.split("?")[0] !== HOSTED_PROVIDERS_PATH) return next();
      if (request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405, { Allow: "GET, HEAD" }).end();
        return;
      }
      if (!sameOrigin(request, true)) {
        response.writeHead(403).end();
        return;
      }
      sendProviderCatalog(request, response, catalog);
    },
    handleUpgrade,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.RAKAZO_LIVE_PREVIEW_PORT || 5183);
  const server = createVoicePreview();
  server.listen(port, "127.0.0.1", () => {
    const address = server.address();
    process.stdout.write(`Rakazo live voice: http://127.0.0.1:${address.port}${PAGE_PATH}\n`);
  });
}
