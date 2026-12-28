import type {
  ActionApprovalRule,
  ApprovalMode,
  SettingsScope,
  SpendingCurrency,
  SpendingLimit,
  SpendingPayment,
  SpendingPeriod,
} from "@rakazo/contracts";
import {
  APPROVAL_RULE_EFFECTS,
  approvalRuleApplies,
  approvalRuleChoices,
  approvalRuleEffectChoices,
  approvalRuleLabel,
  approvalRulePath,
} from "@rakazo/core/action-approval";
import { formatMinorAmount, parseLimitInput } from "@rakazo/core/spending";
import type { Result, Sources } from "../../app.contract.d.ts";
import { Refusal, reply, rethrowBake, rpc } from "../api/client.ts";

type Effect = ActionApprovalRule["effect"];

function approvalTarget(spaceId: string) {
  const scope: SettingsScope = spaceId ? "space" : "account";
  return {
    scope,
    options: { space: spaceId || undefined },
    expectedTarget: spaceId ? { scope, spaceId } : undefined,
  };
}

const GROUP_TITLES: Record<Effect, string> = {
  always_allow: "Always allow",
  require_approval: "Always ask",
  deny: "Blocked",
};

const EFFECT_LABELS: Record<Effect, string> = {
  always_allow: "Allow",
  require_approval: "Ask",
  deny: "Block",
};

const MODES: ReadonlyArray<ApprovalMode> = ["never", "auto", "ask"];
const PERIODS: ReadonlyArray<SpendingPeriod> = ["day", "week", "month", "none"];
const CURRENCIES: ReadonlyArray<SpendingCurrency> = ["usd", "eur", "gbp", "ils"];

const NO_SPENDING: Result<"spendingLimit"> = {
  shown: false,
  hasLimit: false,
  summary: "",
  spent: "",
  amount: "",
  currency: "usd",
  period: "month",
  payments: [],
};

function modeDetail(mode: ApprovalMode, autoAvailable: boolean): string {
  if (mode === "auto")
    return autoAvailable
      ? "A model approves routine actions and asks you about the rest."
      : "Add a model in Settings to use this.";
  if (mode === "never")
    return "Asks only before purchases and the first use of your computer. Only Block rules apply.";
  return "Asks before sending, spending or changing anything in your apps.";
}

function limitSummary({ amount, currency, period }: SpendingLimit): string {
  const shown = formatMinorAmount(amount, currency);
  if (period === "day") return `${shown} a day`;
  if (period === "week") return `${shown} a week`;
  if (period === "month") return `${shown} a month`;
  return `${shown} in total`;
}

function spentSummary(spent: number, { currency, period }: SpendingLimit): string {
  const shown = formatMinorAmount(spent, currency);
  if (period === "day") return `${shown} spent today`;
  if (period === "week") return `${shown} spent this week`;
  if (period === "month") return `${shown} spent this month`;
  return `${shown} spent`;
}

const PAYMENT_DATE = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });

function payment(entry: SpendingPayment): Result<"spendingLimit">["payments"][number] {
  return {
    id: entry.id,
    site: entry.site,
    bot: entry.botName ?? "",
    when: PAYMENT_DATE.format(new Date(entry.createdAt)),
    amount: formatMinorAmount(entry.amount, entry.currency),
  };
}

export const approvalSources: Pick<
  Sources,
  | "approvalSettings"
  | "setApprovalMode"
  | "setApprovalRule"
  | "addApprovalRule"
  | "removeApprovalRule"
  | "spendingLimit"
  | "saveSpendingLimit"
  | "removeSpendingLimit"
> = {
  approvalSettings: async ([spaceId], store) => {
    const { scope, options } = approvalTarget(spaceId);
    const [settings, effective, accountRules] = await Promise.all([
      rpc(store, "autoReview/get", { scope }, options),
      spaceId ? rpc(store, "approvalRules/effective", {}, options) : null,
      spaceId ? null : rpc(store, "approvalRules/list", { scope }, options),
    ]);
    if (effective?.target.scope === "account") {
      return {
        loaded: true,
        spaceInherited: true,
        mode: "",
        autoAvailable: false,
        detail: "",
        groups: [],
        choices: [],
      };
    }
    const rules = effective?.rules ?? accountRules ?? [];
    const mode = effective?.mode ?? settings.mode;
    const awayMode = effective?.awayMode ?? settings.awayMode;
    return {
      loaded: true,
      spaceInherited: false,
      mode,
      autoAvailable: settings.checkerAvailable,
      detail: modeDetail(mode, settings.checkerAvailable),
      groups: APPROVAL_RULE_EFFECTS.map((effect) => ({
        effect,
        title: GROUP_TITLES[effect],
        applies: approvalRuleApplies(mode, effect, awayMode),
        rules: rules
          .filter((rule) => rule.effect === effect)
          .map((rule) => ({
            id: rule.id,
            label: approvalRuleLabel(rule),
            path: approvalRulePath(rule) ?? "",
            effect: rule.effect,
            matchKind: rule.matchKind,
            matchValue: rule.matchValue,
            effects: approvalRuleEffectChoices(rule).map((key) => ({
              key,
              label: EFFECT_LABELS[key],
            })),
          })),
      })).filter((group) => group.rules.length > 0),
      choices: approvalRuleChoices(rules).map((choice) => ({
        value: choice.matchKind === "command" ? `command:${choice.matchValue}` : choice.matchValue,
        label: choice.label,
        search: `${choice.label} ${choice.matchValue}`.toLowerCase(),
      })),
    };
  },

  setApprovalMode: ([spaceId, mode], store) =>
    reply(async () => {
      const next = MODES.find((candidate) => candidate === mode);
      if (!next) return;
      const { scope, options, expectedTarget } = approvalTarget(spaceId);
      await rpc(store, "autoReview/set", { scope, expectedTarget, mode: next }, options);
    }),

  // Saving replaces any other rule on the same match, so the list is read again after it.
  setApprovalRule: ([spaceId, effect, matchKind, matchValue], store) =>
    reply(async () => {
      const next = APPROVAL_RULE_EFFECTS.find((candidate) => candidate === effect);
      if (
        !next ||
        (matchKind !== "tool" &&
          matchKind !== "connector" &&
          matchKind !== "site" &&
          matchKind !== "connection_tool" &&
          matchKind !== "command")
      )
        return;
      const { scope, options, expectedTarget } = approvalTarget(spaceId);
      await rpc(
        store,
        "approvalRules/set",
        { scope, expectedTarget, effect: next, matchKind, matchValue },
        options,
      );
    }),

  // A new rule starts as Always ask, as on the other clients; its row then moves it.
  addApprovalRule: ([spaceId, rawValue], store) =>
    reply(async () => {
      const isCommand = rawValue.startsWith("command:");
      const matchKind = isCommand ? "command" : "tool";
      const matchValue = isCommand ? rawValue.slice("command:".length) : rawValue;
      const { scope, options, expectedTarget } = approvalTarget(spaceId);
      await rpc(
        store,
        "approvalRules/set",
        { scope, expectedTarget, effect: "require_approval", matchKind, matchValue },
        options,
      );
    }),

  removeApprovalRule: ([spaceId, id], store) =>
    reply(async () => {
      const { scope, options, expectedTarget } = approvalTarget(spaceId);
      await rpc(store, "approvalRules/remove", { scope, expectedTarget, id }, options);
    }),

  spendingLimit: async (_args, store) => {
    const status = await rpc(store, "spendingLimit/get", {});
    if (!status.shown) return NO_SPENDING;
    // The payments are extra: without them the limit can still be set.
    let payments: SpendingPayment[] = [];
    try {
      payments = await rpc(store, "spendingLimit/payments", {});
    } catch (error) {
      rethrowBake(error);
    }
    const { limit } = status;
    return {
      shown: true,
      hasLimit: limit !== null,
      summary: limit ? limitSummary(limit) : "None",
      spent: limit ? spentSummary(status.spent, limit) : "",
      amount: limit ? String(limit.amount / 100) : "",
      currency: limit?.currency ?? "usd",
      period: limit?.period ?? "month",
      payments: payments.map(payment),
    };
  },

  saveSpendingLimit: ([amountText, currency, period], store) =>
    reply(async () => {
      const amount = parseLimitInput(amountText);
      const nextCurrency = CURRENCIES.find((candidate) => candidate === currency);
      const nextPeriod = PERIODS.find((candidate) => candidate === period);
      if (amount === null || !nextCurrency || !nextPeriod) throw new Refusal("Enter an amount.");
      await rpc(store, "spendingLimit/set", {
        limit: { amount, currency: nextCurrency, period: nextPeriod },
      });
    }),

  removeSpendingLimit: (_args, store) =>
    reply(async () => {
      await rpc(store, "spendingLimit/set", { limit: null });
    }),
};
