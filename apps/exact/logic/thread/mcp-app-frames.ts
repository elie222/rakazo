import type { MessageBlock } from "@rakazo/contracts";
import { MCP_APP_MIME_TYPE } from "@rakazo/contracts";
import {
  createMcpAppHost,
  mcpAppCsp,
  mcpAppDocument,
  mcpAppShellDocument,
} from "@rakazo/core/mcp-app";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Result, Sources, Storage, Store } from "../../app.contract.d.ts";
import { ApiError, Refusal, rethrowBake, rpc, serverBase } from "../api/client.ts";
import { keepMadeFile, toBytes } from "./attachments.ts";
import { rowBlock } from "./thread-rows.ts";
import type { OpenThread } from "./thread-store.ts";
import { openThread, threadAllMessages, threadTarget } from "./thread-store.ts";

type AppBlock = Extract<MessageBlock, { kind: "app" }>;
type AppFrames = Result<"mcpAppFrames">;
type AppAnswer = Result<"readMcpAppMessage">;
type HostContext = ReturnType<typeof contextFor>;
type AppFrame = {
  id: string;
  rowId: string;
  content: string;
  file: Promise<string | null>;
  app: AppBlock;
  context: HostContext;
  contextWire: string;
  policy: ReturnType<typeof mcpAppCsp>;
  document?: ReturnType<typeof appDocumentHost>;
};

const MAX_RECENT_APP_FRAMES = 32;
const recentFrames = new Map<AppFrame, Map<string, AppFrame>>();
const frames = new WeakMap<OpenThread, Map<string, Map<string, AppFrame>>>();
const EMPTY_ANSWER: AppAnswer = {
  frame: "",
  rowId: "",
  height: 0,
  started: false,
  failed: false,
  wire: "",
  link: "",
  text: "",
};
const MAX_ENVELOPE_LENGTH = 66_000;
const MIN_HEIGHT = 80;

function contextFor(theme: string, zone: string, platform: string, touch: boolean) {
  return {
    theme: theme === "dark" ? "dark" : "light",
    displayMode: "inline",
    availableDisplayModes: ["inline"],
    containerDimensions: { maxHeight: platform === "ios" ? 560 : 640 },
    locale: "en",
    timeZone: zone,
    platform: platform === "ios" ? "mobile" : platform === "macos" ? "desktop" : "web",
    deviceCapabilities: { touch, hover: !touch },
  };
}

function replyWire(messages: object[]): string {
  return messages.length ? JSON.stringify({ type: "rakazo-app:host-batch", messages }) : "";
}

function appDocumentHost(frame: AppFrame, documentId: string) {
  let answer = EMPTY_ANSWER;
  let messages: object[] = [];
  let latestGesture: string | null = null;
  let focused = false;
  let usedGesture: string | null = null;
  let started = false;
  const host = createMcpAppHost({
    input: frame.app.toolArguments,
    result: frame.app.toolResult,
    hostContext: frame.context,
    csp: frame.policy,
    send: (message) => messages.push(message),
    allowAction: () => {
      if (!focused || !latestGesture || latestGesture === usedGesture) return false;
      usedGesture = latestGesture;
      return true;
    },
    openLink: (url) => {
      answer.link = url;
    },
    offerMessage: (text) => {
      answer.text = text;
    },
    onHeight: (height) => {
      answer.height = Math.min(
        Math.max(Math.ceil(height), MIN_HEIGHT),
        frame.context.containerDimensions.maxHeight,
      );
    },
  });
  return {
    id: documentId,
    get started() {
      return started;
    },
    receive(message: unknown, gesture: unknown, hasFocus: boolean): AppAnswer {
      messages = [];
      answer = { ...EMPTY_ANSWER, frame: frame.id, rowId: frame.rowId, wire: "" };
      focused = hasFocus;
      latestGesture = typeof gesture === "string" ? gesture : null;
      answer.started = Boolean(
        message &&
          typeof message === "object" &&
          "method" in message &&
          message.method === "ui/initialize",
      );
      host.receive(message);
      answer.started = answer.started && messages.length > 0;
      started ||= answer.started;
      return { ...answer, wire: replyWire(messages) };
    },
    update(context: HostContext) {
      messages = [];
      Object.assign(frame.context, context);
      host.updateContext(context);
      return replyWire(messages);
    },
  };
}

function keepAppFrame(
  store: Store,
  storage: Storage,
  thread: OpenThread,
  rowId: string,
  app: AppBlock,
  content: string,
  context: HostContext,
): AppFrame {
  const id = crypto.randomUUID();
  const server = serverBase(store);
  const browser = (globalThis as { location?: { hostname?: string } }).location?.hostname;
  const excluded = browser ? [new URL(server).hostname, browser] : [new URL(server).hostname];
  const policy = mcpAppCsp(app.csp, excluded);
  return {
    id,
    rowId,
    content,
    app,
    context,
    contextWire: "",
    policy,
    file: keepMadeFile(storage, "mcp-apps", `${id}.html`, async () => {
      const artifact = await rpc(store, "artifacts/get", {
        ...threadTarget(thread.kind, thread.id),
        artifactId: app.artifactId,
      });
      if (artifact.mimeType !== MCP_APP_MIME_TYPE)
        throw new Refusal("This attachment is not an app.");
      const html = new TextDecoder().decode(toBytes(artifact.contentBase64));
      return mcpAppShellDocument(mcpAppDocument(html, policy, excluded), { exactBridge: true });
    }).catch((error: unknown) => {
      rethrowBake(error);
      console.warn(
        "Could not load Exact MCP app",
        error instanceof ApiError ? error.status : "Invalid app file",
      );
      return null;
    }),
  };
}

function frameList(thread: OpenThread, view: string) {
  const views = frames.get(thread) ?? new Map<string, Map<string, AppFrame>>();
  frames.set(thread, views);
  const list = views.get(view) ?? new Map<string, AppFrame>();
  views.set(view, list);
  return list;
}

function removeFrame(storage: Storage, list: Map<string, AppFrame>, frame: AppFrame) {
  recentFrames.delete(frame);
  if (list.get(frame.rowId) === frame) list.delete(frame.rowId);
  void bestEffort(
    "remove Exact MCP app frame",
    frame.file.then(async (file) => {
      if (file) await storage.fs.rm(file);
    }),
  );
}

function retainFrame(storage: Storage, list: Map<string, AppFrame>, frame: AppFrame) {
  recentFrames.delete(frame);
  recentFrames.set(frame, list);
  const oldest =
    recentFrames.size > MAX_RECENT_APP_FRAMES ? recentFrames.entries().next().value : undefined;
  if (oldest) removeFrame(storage, oldest[1], oldest[0]);
}

export const mcpAppFrameSources: Pick<
  Sources,
  "mcpAppFrames" | "retryMcpAppFrame" | "readMcpAppMessage"
> = {
  mcpAppFrames: async (
    [kind, id, view, rows, theme, zone, platform, touch],
    store,
    storage,
  ): Promise<AppFrames> => {
    const thread = openThread(kind, id);
    const list = frameList(thread, view);
    const chat = `${kind}:${id}`;
    if (!rows.length) return { chat, items: [] };
    const context = contextFor(theme, zone, platform, touch);
    const messages = new Map(threadAllMessages(thread).map((message) => [message.id, message]));
    const items = await Promise.all(
      rows.map(async (rowId): Promise<AppFrames["items"][number]> => {
        const { messageId, index } = rowBlock(rowId);
        const block = (messages.get(messageId)?.blocks as MessageBlock[] | undefined)?.[index];
        const empty = { rowId, id: "", file: "", wire: "", failed: false };
        if (block?.kind !== "app") return empty;
        let frame = list.get(rowId);
        const content =
          frame?.app === block
            ? frame.content
            : JSON.stringify([block.artifactId, block.toolArguments, block.toolResult, block.csp]);
        if (!frame || frame.content !== content) {
          if (frame) removeFrame(storage, list, frame);
          frame = keepAppFrame(
            store,
            storage,
            thread,
            rowId,
            block,
            content,
            contextFor(theme, zone, platform, touch),
          );
          list.set(rowId, frame);
        }
        frame.app = block;
        retainFrame(storage, list, frame);
        const file = await frame.file;
        if (list.get(rowId) !== frame) return empty;
        if (file === null) return { ...empty, failed: true };
        if (!file) return empty;
        const contextChanged =
          frame.context.theme !== context.theme ||
          frame.context.timeZone !== context.timeZone ||
          frame.context.deviceCapabilities.touch !== context.deviceCapabilities.touch;
        if (contextChanged) {
          frame.contextWire = frame.document?.update(context) ?? "";
          Object.assign(frame.context, context);
        }
        // A newer resource read can replace the answer that first carried this notification.
        return { rowId, id: frame.id, file, wire: frame.contextWire, failed: false };
      }),
    );
    return { chat, items };
  },
  retryMcpAppFrame: async ([kind, id, view, rowId], _store, storage) => {
    const list = frames.get(openThread(kind, id))?.get(view);
    const frame = list?.get(rowId);
    if (list && frame && (await frame.file) === null && list.get(rowId) === frame) {
      removeFrame(storage, list, frame);
    }
    return true;
  },
  readMcpAppMessage: ([kind, id, view, rowId, frameId, text, focused]) => {
    if (text.length > MAX_ENVELOPE_LENGTH) return EMPTY_ANSWER;
    const frame = frames.get(openThread(kind, id))?.get(view)?.get(rowId);
    if (!frame || frame.id !== frameId) return EMPTY_ANSWER;
    let envelope: { type?: unknown; documentId?: unknown; message?: unknown; gesture?: unknown };
    try {
      envelope = JSON.parse(text);
    } catch {
      return EMPTY_ANSWER;
    }
    if (typeof envelope?.documentId !== "string" || !envelope.documentId) return EMPTY_ANSWER;
    if (envelope.type === "rakazo-app:document") {
      frame.contextWire = "";
      frame.document = appDocumentHost(frame, envelope.documentId);
      return EMPTY_ANSWER;
    }
    if (frame.document?.id !== envelope.documentId) return EMPTY_ANSWER;
    if (envelope.type === "rakazo-app:timeout" && !frame.document.started)
      return { ...EMPTY_ANSWER, frame: frame.id, rowId, failed: true };
    if (envelope.type !== "rakazo-app:view") return EMPTY_ANSWER;
    return frame.document.receive(envelope.message, envelope.gesture, focused);
  },
};
