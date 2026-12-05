import type { UsageBreakdownInput, UsageDateRange } from "@rakazo/contracts";
import {
  usageBarHeight,
  usageBotLabel,
  usageFormatters,
  usageModelCatalog,
  usageModelKey,
  usageModelLabels,
} from "@rakazo/core/usage-model-labels";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Sources } from "../../app.contract.d.ts";
import { rethrowBake, rpc } from "../api/client.ts";

function readCatalog<T>(label: string, request: Promise<T>): Promise<T | undefined> {
  return request.catch((error: unknown) => {
    rethrowBake(error);
    return bestEffort(label, request);
  });
}

const allowanceLabels = { session: "Session", week: "Weekly", month: "Monthly" };

export const usageSources: Pick<Sources, "usageNames" | "usageReport" | "usageAllowances"> = {
  usageAllowances: async (_, store) => {
    const plans = await rpc(store, "usage/limits", undefined, { space: null });
    const resetTime = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });
    return plans.map((plan) => {
      const count = { session: 0, week: 0, month: 0 };
      const shown = { ...count };
      for (const window of plan.windows) count[window.period] += 1;
      return {
        key: plan.credentialId,
        title: plan.name,
        label: plan.name === plan.label ? "" : plan.label,
        windows: plan.windows.map((window) => {
          const { period } = window;
          const position = ++shown[period];
          const label = allowanceLabels[period];
          const repeated = count[period] > 1;
          const at = window.resetsAt === null ? NaN : Date.parse(window.resetsAt);
          return {
            key: repeated ? `${period}-${position}` : period,
            label: repeated ? `${label} ${position}` : label,
            percent: Math.round(window.usedPercent),
            resets: Number.isFinite(at) ? resetTime.format(at) : "",
          };
        }),
      };
    });
  },
  usageNames: async ([request, options, models], store) => {
    if (!request) return { request, options: [], models: [] };
    const [chat, media] = await Promise.all([
      readCatalog("read usage chat model names", rpc(store, "models/list", undefined)),
      readCatalog("read usage media model names", rpc(store, "models/media", {})),
    ]);
    const names = usageModelLabels(
      options,
      usageModelCatalog(chat, media),
      chat && media ? "Unlisted model" : "Model name unavailable",
    );
    return {
      request,
      options: names.options.map(({ key, label }) => ({ key, label })),
      models: models.map(({ key, provider, model, count, cost }) => {
        const display = names.byKey.get(key);
        const title = names.labelsFor({ provider, model });
        return {
          key,
          label: display?.label ?? title.modelLabel,
          detail: (display ? display.providerLabel : title.providerLabel) ?? "",
          count,
          cost,
        };
      }),
    };
  },
  usageReport: async ([selection, range, spaceId, botId, provider, model], store) => {
    const input: UsageBreakdownInput = {
      range: range as UsageDateRange,
      ...(spaceId ? { spaceId } : {}),
      ...(botId ? { botId } : {}),
      ...(provider && model ? { provider, model } : {}),
    };
    try {
      const report = await rpc(store, "usage/breakdown", input);
      const { count, cost, date } = usageFormatters("en-US", report.overTimeUnit);
      const maxTokens = Math.max(1, ...report.overTime.map(({ totalTokens }) => totalTokens ?? 0));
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
          label: usageBotLabel(bot, "Deleted bot", (name) => `${name} (deleted)`),
        })),
        modelOptions: report.modelOptions.map((option) => ({
          ...option,
          key: usageModelKey(option),
        })),
        models: report.models.map((row) => ({
          key: usageModelKey(row),
          provider: row.provider,
          model: row.model,
          count: `${count(row.modelCalls)} calls, ${count(row.inputTokens)} input, ${count(row.cachedTokens)} cached, ${count(row.outputTokens)} output`,
          cost: cost(row.costUsd),
        })),
        routines: report.routines.some((row) => row.id)
          ? report.routines.map((row) => ({
              key: row.id ?? "other",
              label: row.id ? row.name || "Deleted routine" : "Chats and other work",
              detail: row.botName ?? "",
              count: `${count(row.runs)} runs, ${count(row.totalTokens)} tokens`,
              cost: cost(row.costUsd),
            }))
          : [],
        history: report.overTime.map((point) => ({
          line: {
            key: point.date,
            label: date(point.date),
            detail: "",
            count: `${count(point.totalTokens)} tokens`,
            cost: cost(point.costUsd),
          },
          height: usageBarHeight(point.totalTokens, maxTokens),
          unknown: point.totalTokens == null,
        })),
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
