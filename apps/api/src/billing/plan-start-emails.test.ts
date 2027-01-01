import { expect, it, vi } from "vitest";
import { schedulePlanStartEmails } from "./plan-start-emails.js";

it("keeps the import email a day after a late model-credit reminder", async () => {
  const hour = 60 * 60 * 1000;
  const now = 36 * hour;
  const scheduled = new Map<string, number>();
  vi.useFakeTimers({ now });
  try {
    await schedulePlanStartEmails(
      {
        modelCredits: true,
        ownerUserId: async () => "owner",
        schedule: async (kind, _target, dueAt) => {
          scheduled.set(kind, dueAt.getTime());
        },
      },
      "organization",
      {
        subscriptionId: "subscription",
        subscriptionItemId: "item",
        priceId: "price",
        status: "active",
        seats: 1,
        trialEndsAt: null,
        currentPeriodStartsAt: new Date(0),
        currentPeriodEndsAt: new Date(720 * hour),
        cancelAtPeriodEnd: false,
        endedAt: null,
        byokPlan: true,
        byokTier: "standard",
        byokInterval: "month",
        byokPriceCents: 1500,
      },
    );
    expect(scheduled.get("model-credit")).toBe(now + 24 * hour);
    expect(scheduled.get("agent-import")).toBe(now + 48 * hour);
  } finally {
    vi.useRealTimers();
  }
});

it("skips the model-credit reminder for unified AI-included plans", async () => {
  const hour = 60 * 60 * 1000;
  const now = 10 * hour;
  const scheduled = new Map<string, number>();
  vi.useFakeTimers({ now });
  try {
    await schedulePlanStartEmails(
      {
        modelCredits: true,
        ownerUserId: async () => "owner",
        schedule: async (kind, _target, dueAt) => {
          scheduled.set(kind, dueAt.getTime());
        },
      },
      "organization",
      {
        subscriptionId: "subscription",
        subscriptionItemId: "item",
        priceId: "price",
        status: "trialing",
        seats: 1,
        trialEndsAt: new Date(now + 7 * 24 * hour),
        currentPeriodStartsAt: new Date(now),
        currentPeriodEndsAt: new Date(now + 7 * 24 * hour),
        cancelAtPeriodEnd: false,
        endedAt: null,
        byokPlan: true,
        byokTier: "standard",
        byokInterval: "month",
        byokPriceCents: 2000,
      },
    );
    expect(scheduled.has("model-credit")).toBe(false);
    expect(scheduled.get("agent-import")).toBe(now + 48 * hour);
  } finally {
    vi.useRealTimers();
  }
});
