import type { Route } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { BillingStatus, PlanLimits, UsageBreakdownInput } from "@rakazo/contracts";
import {
  captureScreenshot,
  chooseOption,
  completeOnboarding,
  openUserSettings,
  rpc,
  signup,
} from "../helpers/helpers";

const hours = (count: number) => new Date(Date.now() + count * 3_600_000).toISOString();

// Provider allowances are read with a real subscription sign-in, which e2e never has.
const plans: PlanLimits[] = [
  {
    credentialId: "claude",
    name: "Claude",
    label: "Claude",
    windows: [
      { period: "session", usedPercent: 38, resetsAt: hours(2.5) },
      { period: "week", usedPercent: 64, resetsAt: hours(80) },
    ],
  },
  {
    credentialId: "chatgpt",
    name: "ChatGPT",
    label: "work@example.com",
    windows: [
      { period: "session", usedPercent: 93, resetsAt: hours(0.4) },
      { period: "week", usedPercent: 21, resetsAt: hours(130) },
    ],
  },
];

// A full history, so the screenshot shows the breakdown under the allowances.
const summary = {
  runs: 42,
  inputTokens: 910_000,
  outputTokens: 86_000,
  totalTokens: 996_000,
  costUsd: 4.2,
  modelCalls: 180,
  models: [
    {
      provider: "subscription",
      model: "claude-sonnet-4-5",
      inputTokens: 910_000,
      outputTokens: 86_000,
      totalTokens: 996_000,
      costUsd: 4.2,
      modelCalls: 180,
    },
  ],
};

const breakdown = {
  range: "30d",
  bots: [
    {
      id: "bot-1",
      name: "Assistant",
      deleted: false,
      runs: 42,
      inputTokens: 910_000,
      outputTokens: 86_000,
      totalTokens: 996_000,
      costUsd: 4.2,
      modelCalls: 180,
    },
  ],
  modelOptions: [
    { provider: "subscription", model: "claude-sonnet-4-5" },
    { provider: "openrouter", model: "google/gemini-2.5-flash-image" },
    { provider: "retired", model: "opaque-legacy-id" },
  ],
  totals: {
    runs: 42,
    inputTokens: 910_000,
    outputTokens: 86_000,
    totalTokens: 996_000,
    costUsd: 4.44,
    modelCalls: 186,
  },
  models: [
    ...summary.models.map((model) => ({
      ...model,
      inputTokens: model.inputTokens - 10,
      outputTokens: model.outputTokens - 2,
      totalTokens: model.totalTokens - 12,
      costUsd: model.costUsd - 0.001,
      modelCalls: model.modelCalls - 1,
      cachedTokens: 0,
    })),
    // Images made on the member's own key count no tokens.
    {
      provider: "openrouter",
      model: "google/gemini-2.5-flash-image",
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      costUsd: 0.24,
      modelCalls: 6,
      cachedTokens: null,
    },
    {
      provider: "retired",
      model: "opaque-legacy-id",
      inputTokens: 10,
      outputTokens: 2,
      totalTokens: 12,
      costUsd: 0.001,
      modelCalls: 1,
      cachedTokens: 0,
    },
  ],
  routines: [
    {
      id: "routine-1",
      name: "Morning brief",
      botName: "Assistant",
      runs: 30,
      inputTokens: 700_000,
      outputTokens: 60_000,
      totalTokens: 760_000,
      costUsd: 3.2,
      modelCalls: 140,
    },
    {
      id: null,
      name: null,
      botName: null,
      runs: 12,
      inputTokens: 210_000,
      outputTokens: 26_000,
      totalTokens: 236_000,
      costUsd: 1.24,
      modelCalls: 46,
    },
  ],
  overTimeUnit: "day",
  overTime: [
    {
      date: "2026-11-10",
      inputTokens: 310_000,
      outputTokens: 26_000,
      totalTokens: 336_000,
      costUsd: 1.4,
      modelCalls: 60,
    },
    {
      date: "2026-11-11",
      inputTokens: 300_000,
      outputTokens: 30_000,
      totalTokens: 330_000,
      costUsd: 1.4,
      modelCalls: 60,
    },
    {
      date: "2026-11-12",
      inputTokens: 300_000,
      outputTokens: 30_000,
      totalTokens: 330_000,
      costUsd: 1.4,
      modelCalls: 60,
    },
  ],
};

const monthlyUsage = Array.from({ length: 30 }, (_, index) => {
  const day = index + 1;
  const totalTokens = 12_000 + (day % 7) * 6_000 + (day % 4) * 4_000;
  return {
    date: `2026-11-${String(day).padStart(2, "0")}`,
    inputTokens: totalTokens * 0.9,
    outputTokens: totalTokens * 0.1,
    totalTokens,
    costUsd: totalTokens / 237_000,
    modelCalls: 6,
  };
});

async function enableBilling(route: Route, path: "me" | "bootstrap") {
  const response = await route.fetch();
  const body = (await response.json()) as { json?: Record<string, unknown> };
  const me = path === "me" ? body.json : (body.json?.me as Record<string, unknown> | undefined);
  if (me) me.billingEnabled = true;
  await route.fulfill({ response, json: body });
}

const creditStatus: BillingStatus = {
  access: true,
  canManage: true,
  trialAvailable: false,
  trialDays: 7,
  state: "active",
  price: null,
  seats: 1,
  trialEndsAt: null,
  currentPeriodEndsAt: null,
  cancelAtPeriodEnd: false,
  hasCustomer: true,
  funding: "credits",
  balanceUsd: 12.5,
};

test("account menu shows the usage hint and Usage shows allowances and credits only when present", async ({
  page,
}, testInfo) => {
  await page.route("**/rpc/models/list", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { json: unknown[] };
    await route.fulfill({
      response,
      json: {
        json: [
          ...body.json,
          {
            provider: "subscription",
            providerName: "Anthropic",
            id: "claude-sonnet-4-5",
            label: "Claude Sonnet 4.5",
            billing: "subscription",
          },
        ],
      },
    });
  });
  const draw = {
    credentialId: "media-key",
    modelId: "google/gemini-2.5-flash-image",
    label: "Google: Gemini 2.5 Flash Image",
    provider: "openrouter",
    connectionLabel: "OpenRouter",
  };
  await page.route("**/rpc/models/media", (route) =>
    route.fulfill({
      json: {
        json: {
          image: { options: [draw], selected: draw },
          video: { options: [], selected: null },
        },
      },
    }),
  );
  let refreshed = false;
  await page.route("**/rpc/usage/limits", (route) => {
    const body = route.request().postDataJSON() as {
      json?: { refresh?: boolean; credentialId?: string };
    } | null;
    if (body?.json?.refresh && body.json.credentialId === "claude") refreshed = true;
    return route.fulfill({
      json: {
        json: refreshed
          ? plans.map((plan) =>
              plan.credentialId === "claude" ? { ...plan, status: "stale" } : plan,
            )
          : plans,
      },
    });
  });
  await page.route("**/rpc/usage/summary", (route) => route.fulfill({ json: { json: summary } }));
  await page.route("**/rpc/usage/breakdown", (route) => {
    const { json: input } = route.request().postDataJSON() as { json: UsageBreakdownInput };
    const filtered = input.botId === "bot-1" && input.range === "7d";
    const point = breakdown.overTime[2]!;
    return route.fulfill({
      json: {
        json: {
          ...breakdown,
          range: input.range,
          overTime: input.range === "30d" ? monthlyUsage : breakdown.overTime,
          ...(filtered
            ? {
                totals: { ...point, runs: 14, partial: ["inputTokens", "totalTokens"] },
                models: [
                  {
                    provider: "subscription",
                    model: "claude-sonnet-4-5",
                    ...point,
                    cachedTokens: 0,
                    partial: ["inputTokens", "totalTokens"],
                  },
                ],
                routines: [],
                overTime: [point],
              }
            : {}),
        },
      },
    });
  });
  const stamp = Date.now();
  await signup(page, `usage-limits-${stamp}@rakazo.test`, "password12", "Usage limits");
  await completeOnboarding(page);

  await page.getByTestId("user-menu-trigger").click();
  const usage = page.getByRole("button", { name: /^Usage/ });
  // ChatGPT is nearly out for this session, but Claude still has room.
  await expect(usage).toContainText("36% left");
  await captureScreenshot(page, testInfo, "usage-limits-account-menu");

  await usage.click();
  const settings = page.getByTestId("user-settings");
  await expect(settings).toHaveAttribute("data-settings-section", "usage");
  const cards = settings.getByTestId("plan-limits");
  await expect(cards).toHaveCount(2);
  await expect(cards.first()).toContainText("Claude");
  await expect(cards.first()).toContainText("36% left");
  await expect(cards.first().getByRole("progressbar", { name: "Weekly" })).toHaveAttribute(
    "aria-valuenow",
    "36",
  );
  await expect(cards.nth(1)).toContainText("work@example.com");
  await cards.first().getByRole("button", { name: "Refresh Claude allowance" }).click();
  await expect(cards.first().getByTestId("plan-limits-stale")).toBeVisible();
  await expect(settings.getByTestId("credit-balance")).toHaveCount(0);
  await expect(settings.getByRole("cell", { name: /Claude Sonnet 4.5/ })).toBeVisible();
  await expect(settings.getByRole("cell", { name: /Claude Sonnet 4.5/ })).toContainText(
    "Anthropic",
  );
  const unlisted = settings.getByRole("cell", { name: "Unlisted model", exact: true });
  await expect(unlisted).toBeVisible();
  await expect(settings.getByRole("row").filter({ hasText: "Gemini 2.5 Flash Image" })).toHaveText(
    /Google: Gemini 2\.5 Flash ImageOpenRouter6—{3}\$0\.24/,
  );
  await expect(settings).not.toContainText("opaque-legacy-id");
  await unlisted.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "usage-model-labels");
  const routineUsage = settings.getByRole("table").filter({
    has: page.getByRole("columnheader", { name: "Routine" }),
  });
  await expect(routineUsage.getByRole("row", { name: /Morning brief/ })).toContainText("$3.20");
  await expect(routineUsage.getByRole("row", { name: /Chats and other work/ })).toBeVisible();
  await routineUsage.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "usage-by-routine");
  const botFilter = settings.getByRole("combobox", { name: "Bot" });
  await expect(botFilter).toHaveText("All bots");
  await botFilter.click();
  await expect(page.getByRole("option")).toHaveText(["All bots", "Assistant"]);
  await page.keyboard.press("Escape");
  await expect(settings.getByRole("button", { name: "30 days" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(settings.getByText("Usage over time")).toBeVisible();
  await captureScreenshot(page, testInfo, "usage-limits-settings");
  const bars = settings.getByTestId("usage-bars");
  const axis = settings.getByTestId("usage-axis");
  await expect(bars.getByRole("button")).toHaveCount(30);
  await expect(axis.locator(":scope > span")).toHaveText(["Nov 1", "Nov 30"]);
  await axis.locator("..").scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "usage-over-time-30-days");

  const requests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/rpc/usage/breakdown")) requests.push(request.postData() ?? "");
  });
  await chooseOption(botFilter, "Assistant");
  await settings.getByRole("button", { name: "7 days" }).click();
  await expect(settings.getByRole("button", { name: "7 days" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect
    .poll(() => requests.some((body) => body.includes('"botId":"bot-1"') && body.includes('"7d"')))
    .toBe(true);
  const totals = settings.getByTestId("usage-settings").locator("dl");
  // One call in this range reported no token count, so the total is marked as a lower bound.
  await expect(totals).toContainText("330,000+");
  await captureScreenshot(page, testInfo, "usage-tokens-partial");
  await expect(totals).toContainText("$1.40");
  await expect(settings.getByRole("row").filter({ hasText: "Claude Sonnet 4.5" })).toContainText(
    "300,000",
  );
  await expect(settings.getByRole("button", { name: "Nov 12: 330,000 tokens, $1.40" })).toHaveCount(
    1,
  );
  await captureScreenshot(page, testInfo, "usage-limits-settings-filtered");
  await settings.getByRole("cell", { name: /Claude Sonnet 4.5/ }).scrollIntoViewIfNeeded();
  const bar = settings.getByRole("button", { name: "Nov 12: 330,000 tokens, $1.40" });
  await bar.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(bar).toBeFocused();
  const tooltip = page.locator('[data-slot="tooltip-content"]');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText("Nov 12: 330,000 tokens, $1.40");
  await page.keyboard.press("Escape");
  await captureScreenshot(page, testInfo, "usage-limits-chart");

  await page.route("**/api/auth/capabilities", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), billing: true } });
  });
  await page.route("**/rpc/me", (route) => enableBilling(route, "me"));
  await page.route("**/rpc/bootstrap", (route) => enableBilling(route, "bootstrap"));
  await page.route("**/rpc/billing/status", (route) =>
    route.fulfill({ json: { json: creditStatus } }),
  );
  await page.reload();
  await openUserSettings(page, "usage");
  await expect(page.getByTestId("credit-balance")).toContainText("1,250 credits left");
  await captureScreenshot(page, testInfo, "usage-limits-settings-credits");

  // Spend by kind sits beside credits, with what is left of each limited kind.
  await page.route("**/rpc/billing/status", (route) =>
    route.fulfill({
      json: {
        json: {
          ...creditStatus,
          kindUsage: [
            { kind: "model", usedUsd: 4.2 },
            { kind: "image", usedUsd: 0.38, limit: { limitUsd: 1, leftUsd: 0.62 } },
          ],
        },
      },
    }),
  );
  await page.reload();
  await openUserSettings(page, "usage");
  const kinds = page.getByTestId("kind-usage");
  await expect(kinds.first()).toContainText("Chat");
  await expect(kinds.nth(1)).toContainText("62 of 100 credits left");
  await captureScreenshot(page, testInfo, "usage-kind-usage");
});

test("Usage adds up every Space, and breaks it down by Space once there are two", async ({
  page,
}, testInfo) => {
  const inputs: UsageBreakdownInput[] = [];
  await page.route("**/rpc/usage/breakdown", (route) => {
    const { json: input } = route.request().postDataJSON() as { json: UsageBreakdownInput };
    inputs.push(input);
    return route.fulfill({ json: { json: { ...breakdown, range: input.range } } });
  });
  const stamp = Date.now();
  await signup(page, `usage-spaces-${stamp}@rakazo.test`, "password12", "Usage spaces");
  await completeOnboarding(page);
  const work = await rpc<{ id: string }>(page, "spaces/create", { name: "Work" });

  const settings = await openUserSettings(page, "usage");
  const spaceFilter = settings.getByRole("combobox", { name: "Space" });
  await expect(spaceFilter).toHaveText("All Spaces");
  await expect.poll(() => inputs.at(-1)).toEqual({ range: "30d" });
  await captureScreenshot(page, testInfo, "usage-all-spaces");

  await chooseOption(spaceFilter, "Work");
  await expect.poll(() => inputs.at(-1)).toEqual({ range: "30d", spaceId: work.id });
  await captureScreenshot(page, testInfo, "usage-one-space");
});
