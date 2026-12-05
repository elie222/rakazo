import type { MessageBlock } from "@rakazo/contracts";
import { CHART_RUNTIME_PATH, chartViewerDocument } from "@rakazo/core/page-viewer";
import type { Result, Sources, Storage, Store } from "../../app.contract.d.ts";
import { rethrowBake, serverBase } from "../api/client.ts";
import { keepMadeFile } from "./attachments.ts";
import { rowBlock } from "./thread-rows.ts";
import { openThread } from "./thread-store.ts";

type Chart = Extract<MessageBlock, { kind: "chart" }>;
type Theme = "light" | "dark";
type Frame = Result<"chartFrames">[number];

let runtime: { url: string; script: Promise<string> } | undefined;

function chartRuntime(store: Store): Promise<string> {
  const url = `${serverBase(store)}${CHART_RUNTIME_PATH}`;
  if (runtime?.url === url) return runtime.script;
  const script = fetch(url, { exactTimeout: 15_000 })
    .then((response) => {
      if (!response.ok) throw new Error("Could not load the chart runtime");
      return response.text();
    })
    .catch((error: unknown) => {
      if (runtime?.script === script) runtime = undefined;
      throw error;
    });
  runtime = { url, script };
  return script;
}

const files = new WeakMap<Chart, Partial<Record<Theme, Promise<string>>>>();

function chartFile(store: Store, storage: Storage, chart: Chart, theme: Theme) {
  const cached = files.get(chart) ?? {};
  files.set(chart, cached);
  // A refreshed block gets a new frame URL, so a late older write cannot replace it.
  cached[theme] ??= keepMadeFile(storage, "charts", `${crypto.randomUUID()}.html`, async () =>
    chartViewerDocument(await chartRuntime(store), chart, theme),
  )
    .then((file) => {
      if (!file) delete cached[theme];
      return file;
    })
    .catch((error: unknown) => {
      delete cached[theme];
      throw error;
    });
  return cached[theme];
}

export const chartSources: Pick<Sources, "chartFrames"> = {
  chartFrames: async ([kind, chatId, rowIds, theme], store, storage) => {
    if (!rowIds.length) return [];
    const thread = openThread(kind, chatId);
    const messages = new Map(thread.snapshot?.messages.map((message) => [message.id, message]));
    return Promise.all(
      rowIds.map(async (rowId): Promise<Frame> => {
        const { messageId, index } = rowBlock(rowId);
        const chart = (messages.get(messageId)?.blocks as MessageBlock[] | undefined)?.[index];
        if (chart?.kind !== "chart") return { rowId, file: "", failed: true };
        try {
          const file = await chartFile(store, storage, chart, theme === "dark" ? "dark" : "light");
          return { rowId, file, failed: !file };
        } catch (error) {
          rethrowBake(error);
          return { rowId, file: "", failed: true };
        }
      }),
    );
  },
};
