import type { MessageBlock } from "@rakazo/contracts";
import { CHART_RUNTIME_PATH, chartViewerDocument } from "@rakazo/core/page-viewer";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Result, Sources, Storage, Store } from "../../app.contract.d.ts";
import { rethrowBake } from "../api/client.ts";
import { viewerRuntime } from "../api/viewer-runtime.ts";
import { keepMadeFile } from "./attachments.ts";
import { peerChartHistory } from "./peer-chat.ts";
import { rowBlock } from "./thread-rows.ts";
import type { OpenThread } from "./thread-store.ts";
import { openThread, threadAllMessages } from "./thread-store.ts";

type Chart = Extract<MessageBlock, { kind: "chart" }>;
type Theme = "light" | "dark";
type Frame = Result<"chartFrames">["items"][number];

const chartRuntime = viewerRuntime(CHART_RUNTIME_PATH, "Could not load the chart runtime", {
  rememberFailure: true,
});

const MAX_RECENT_CHART_FILES = 32;
type CachedChart = {
  chart: Chart;
  contents: string;
  file: Promise<string>;
  scope: Map<string, CachedChart>;
  key: string;
};
function frameCache() {
  return {
    byThread: new WeakMap<OpenThread, Map<string, CachedChart>>(),
    recent: new Set<CachedChart>(),
  };
}

const threadCache = frameCache();
const peerCache = frameCache();

function forgetChart(recent: Set<CachedChart>, chart: CachedChart) {
  recent.delete(chart);
  if (chart.scope.get(chart.key) === chart) chart.scope.delete(chart.key);
}

async function chartFile(
  store: Store,
  storage: Storage,
  { byThread, recent }: ReturnType<typeof frameCache>,
  thread: OpenThread,
  rowId: string,
  chart: Chart,
  theme: Theme,
) {
  const scope = byThread.get(thread) ?? new Map<string, CachedChart>();
  byThread.set(thread, scope);
  const key = `${rowId}:${theme}`;
  const previous = scope.get(key);
  const contents =
    previous?.chart === chart ? previous.contents : JSON.stringify([chart.spec, chart.data]);
  if (previous?.contents === contents) {
    previous.chart = chart;
    recent.delete(previous);
    recent.add(previous);
    return previous.file;
  }

  // A changed chart has its own URL. An older write cannot replace the current frame.
  const cached: CachedChart = {
    chart,
    contents,
    scope,
    key,
    file: keepMadeFile(storage, "charts", `${crypto.randomUUID()}.html`, async () =>
      chartViewerDocument(await chartRuntime.read(store), chart, theme),
    ).then(
      (file) => {
        if (!file) forgetChart(recent, cached);
        return file;
      },
      (error: unknown) => {
        forgetChart(recent, cached);
        throw error;
      },
    ),
  };
  scope.set(key, cached);
  recent.add(cached);
  const oldest = recent.size > MAX_RECENT_CHART_FILES ? recent.values().next().value : undefined;
  if (!oldest) return cached.file;
  forgetChart(recent, oldest);
  const cleanup = bestEffort(
    "remove old Exact chart",
    oldest.file.then(async (file) => {
      if (file) await storage.fs.rm(file);
    }),
  );
  const [file] = await Promise.all([cached.file, cleanup]);
  return file;
}

async function frame(
  store: Store,
  storage: Storage,
  cache: ReturnType<typeof frameCache>,
  thread: OpenThread,
  rowId: string,
  chart: MessageBlock | undefined,
  theme: string,
): Promise<Frame> {
  if (chart?.kind === "chart") {
    try {
      const file = await chartFile(
        store,
        storage,
        cache,
        thread,
        rowId,
        chart,
        theme === "dark" ? "dark" : "light",
      );
      return { rowId, file, failed: !file };
    } catch (error) {
      rethrowBake(error);
    }
  }
  return { rowId, file: "", failed: true };
}

export const chartSources: Pick<Sources, "chartFrames" | "peerChartFrames" | "retryChartRuntime"> =
  {
    retryChartRuntime: () => {
      chartRuntime.retry();
      return true;
    },
    peerChartFrames: async ([historyId, rowIds, theme], store, storage) => {
      const history = rowIds.length ? peerChartHistory(store, historyId) : undefined;
      if (!history) return { chat: historyId, items: [] };
      const items = await Promise.all(
        rowIds
          .slice(-16)
          .map((rowId) =>
            frame(
              store,
              storage,
              peerCache,
              history.thread,
              rowId,
              history.charts.get(rowId),
              theme,
            ),
          ),
      );
      return { chat: historyId, items: peerChartHistory(store, historyId) ? items : [] };
    },
    chartFrames: async ([kind, chatId, rowIds, theme], store, storage) => {
      const chat = `${kind}:${chatId}`;
      if (!rowIds.length) return { chat, items: [] };
      const thread = openThread(kind, chatId);
      const messages = new Map(threadAllMessages(thread).map((message) => [message.id, message]));
      const items = await Promise.all(
        rowIds.map((rowId) => {
          const { messageId, index } = rowBlock(rowId);
          const chart = (messages.get(messageId)?.blocks as MessageBlock[] | undefined)?.[index];
          return frame(store, storage, threadCache, thread, rowId, chart, theme);
        }),
      );
      return { chat, items };
    },
  };
