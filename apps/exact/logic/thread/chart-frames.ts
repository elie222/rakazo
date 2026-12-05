import { MessageBlock } from "@rakazo/contracts";
import { CHART_RUNTIME_PATH, chartViewerDocument } from "@rakazo/core/page-viewer";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Result, Sources, Storage, Store } from "../../app.contract.d.ts";
import { rethrowBake } from "../api/client.ts";
import { viewerRuntime } from "../api/viewer-runtime.ts";
import { keepMadeFile } from "./attachments.ts";
import { rowBlock } from "./thread-rows.ts";
import type { OpenThread } from "./thread-store.ts";
import { openThread } from "./thread-store.ts";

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
const byThread = new WeakMap<OpenThread, Map<string, CachedChart>>();
const recent = new Set<CachedChart>();

function forgetChart(chart: CachedChart) {
  recent.delete(chart);
  if (chart.scope.get(chart.key) === chart) chart.scope.delete(chart.key);
}

async function chartFile(
  store: Store,
  storage: Storage,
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
        if (!file) forgetChart(cached);
        return file;
      },
      (error: unknown) => {
        forgetChart(cached);
        throw error;
      },
    ),
  };
  scope.set(key, cached);
  recent.add(cached);
  const oldest = recent.size > MAX_RECENT_CHART_FILES ? recent.values().next().value : undefined;
  if (!oldest) return cached.file;
  forgetChart(oldest);
  const cleanup = bestEffort(
    "remove old Exact chart",
    oldest.file.then(async (file) => {
      if (file) await storage.fs.rm(file);
    }),
  );
  const [file] = await Promise.all([cached.file, cleanup]);
  return file;
}

export const chartSources: Pick<Sources, "chartFrames" | "peerChartFrames" | "retryChartRuntime"> =
  {
    retryChartRuntime: () => {
      chartRuntime.retry();
      return true;
    },
    peerChartFrames: async ([botId, charts, theme], store, storage) => {
      const chat = `bot:${botId}`;
      if (!botId || !charts.length) return { chat, items: [] };
      const thread = openThread("bot", botId);
      const items = await Promise.all(
        charts.map(async ({ id: rowId, payload }): Promise<Frame> => {
          try {
            const chart = MessageBlock.safeParse(JSON.parse(payload));
            if (!chart.success || chart.data.kind !== "chart")
              return { rowId, file: "", failed: true };
            const file = await chartFile(
              store,
              storage,
              thread,
              rowId,
              chart.data,
              theme === "dark" ? "dark" : "light",
            );
            return { rowId, file, failed: !file };
          } catch (error) {
            rethrowBake(error);
            return { rowId, file: "", failed: true };
          }
        }),
      );
      return { chat, items };
    },
    chartFrames: async ([kind, chatId, rowIds, theme], store, storage) => {
      const chat = `${kind}:${chatId}`;
      if (!rowIds.length) return { chat, items: [] };
      const thread = openThread(kind, chatId);
      const messages = new Map(thread.snapshot?.messages.map((message) => [message.id, message]));
      const items = await Promise.all(
        rowIds.map(async (rowId): Promise<Frame> => {
          const { messageId, index } = rowBlock(rowId);
          const chart = (messages.get(messageId)?.blocks as MessageBlock[] | undefined)?.[index];
          if (chart?.kind !== "chart") return { rowId, file: "", failed: true };
          try {
            const file = await chartFile(
              store,
              storage,
              thread,
              rowId,
              chart,
              theme === "dark" ? "dark" : "light",
            );
            return { rowId, file, failed: !file };
          } catch (error) {
            rethrowBake(error);
            return { rowId, file: "", failed: true };
          }
        }),
      );
      return { chat, items };
    },
  };
