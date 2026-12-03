import type { UsageBreakdown, UsageBreakdownInput, UsageDateRange } from "@rakazo/contracts";
import { usageModelKey, usageModelLabels } from "@rakazo/core/usage-model-labels";
import type { Result, Sources } from "../../app.contract.d.ts";
import { ApiError, rethrowBake, rpc } from "../api/client.ts";

type Report = Result<"usageReport">;

const counts = new Intl.NumberFormat("en-US");
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const days = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const months = new Intl.DateTimeFormat("en-US", {
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

function count(value: number | null | undefined): string {
  return value == null ? "—" : counts.format(value);
}

function cost(value: number | null | undefined): string {
  if (value == null) return "—";
  return value > 0 && value < 0.01 ? `<${usd.format(0.01)}` : usd.format(value);
}

function historyOf({ overTime, overTimeUnit }: UsageBreakdown): Report["history"] {
  const dates = overTimeUnit === "month" ? months : days;
  return overTime.map((point) => ({
    key: point.date,
    label: dates.format(new Date(`${point.date}T00:00:00Z`)),
    detail: "",
    count: `${count(point.totalTokens)} tokens`,
    cost: cost(point.costUsd),
  }));
}

function catalogUnavailable(catalog: string, error: unknown): null {
  rethrowBake(error);
  console.warn(
    "Could not read model names for Usage.",
    catalog,
    error instanceof ApiError ? error.status : "network",
  );
  return null;
}

export const usageSources: Pick<Sources, "usageReport"> = {
  usageReport: async ([selection, range, spaceId, botId, provider, model], store) => {
    const input: UsageBreakdownInput = {
      range: range as UsageDateRange,
      ...(spaceId ? { spaceId } : {}),
      ...(botId ? { botId } : {}),
      ...(provider && model ? { provider, model } : {}),
    };
    try {
      const [report, chat, media] = await Promise.all([
        rpc(store, "usage/breakdown", input),
        rpc(store, "models/list", undefined).catch((error: unknown) =>
          catalogUnavailable("chat", error),
        ),
        rpc(store, "models/media", {}).catch((error: unknown) =>
          catalogUnavailable("media", error),
        ),
      ]);
      const catalog = [
        ...(chat ?? []),
        ...(media ? [...media.image.options, ...media.video.options] : []).map((option) => ({
          provider: option.provider,
          id: option.modelId,
          label: option.label,
        })),
      ];
      const names = usageModelLabels(
        report.modelOptions,
        catalog,
        chat ? "Unlisted model" : "Model name unavailable",
      );
      return {
        selection,
        loaded: true,
        empty: !report.models.length && !report.totals.runs,
        error: "",
        runs: count(report.totals.runs),
        tokens: `${count(report.totals.totalTokens)}${report.totals.tokensPartial ? "+" : ""}`,
        cost: cost(report.totals.costUsd),
        bots: report.bots.map((bot) => ({
          key: bot.id,
          label: bot.name ? `${bot.name}${bot.deleted ? " (deleted)" : ""}` : "Deleted bot",
        })),
        modelOptions: report.modelOptions.map((option) => {
          const key = usageModelKey(option);
          return {
            ...option,
            key,
            label: names.byKey.get(key)?.label ?? names.labelsFor(option).modelLabel,
          };
        }),
        models: report.models.map((row) => {
          const key = usageModelKey(row);
          const display = names.byKey.get(key);
          const title = names.labelsFor(row);
          return {
            key,
            label: display?.label ?? title.modelLabel,
            detail: (display ? display.providerLabel : title.providerLabel) ?? "",
            count: `${count(row.modelCalls)} calls · ${count(row.inputTokens)} input · ${count(row.cachedTokens)} cached · ${count(row.outputTokens)} output`,
            cost: cost(row.costUsd),
          };
        }),
        routines: report.routines.some((row) => row.id)
          ? report.routines.map((row) => ({
              key: row.id ?? "other",
              label: row.id ? row.name || "Deleted routine" : "Chats and other work",
              detail: row.botName ?? "",
              count: `${count(row.runs)} runs · ${count(row.totalTokens)} tokens`,
              cost: cost(row.costUsd),
            }))
          : [],
        history: historyOf(report),
      };
    } catch (error) {
      rethrowBake(error);
      return {
        selection,
        loaded: true,
        empty: false,
        error: "Could not load usage.",
        runs: "",
        tokens: "",
        cost: "",
        bots: [],
        modelOptions: [],
        models: [],
        routines: [],
        history: [],
      };
    }
  },
};
