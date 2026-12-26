import { describe, expect, it } from "vitest";
import { CreateRoutineInput } from "./routine.js";
import {
  legacyRoutineFromSubscriptions,
  RoutineSubscriptionsSchema,
  subscriptionsFromLegacyRoutine,
} from "./routine-subscriptions.js";

describe("routine subscriptions", () => {
  it("round-trips legacy columns and event filters losslessly while preserving watch filters", () => {
    const legacy = {
      webhookEnabled: true,
      githubEnabled: true,
      emailSenders: "domain" as const,
      messageProvider: "slack",
      eventFilters: {
        webhook: { contains: ["invoice"], where: { "data.status": ["paid"] } },
        git: { where: { action: ["opened"], branch: ["main"] } },
        email: { where: { from: ["alice@example.com"] }, description: "a customer complaint" },
        chat: { contains: ["urgent"], where: { channel: ["ops"] } },
        watch: { where: { status: ["open"] } },
      },
    };

    const subscriptions = subscriptionsFromLegacyRoutine(legacy);
    expect(subscriptions).toEqual([
      { kind: "webhook", contains: ["invoice"], where: { "data.status": ["paid"] } },
      { kind: "git", where: { action: ["opened"], branch: ["main"] } },
      {
        kind: "email",
        senders: "domain",
        where: { from: ["alice@example.com"] },
        description: "a customer complaint",
      },
      { kind: "chat", provider: "slack", contains: ["urgent"], where: { channel: ["ops"] } },
    ]);

    expect(legacyRoutineFromSubscriptions(subscriptions, legacy.eventFilters.watch)).toEqual(
      legacy,
    );
  });

  it("keeps a watch narrowed by a description alone", () => {
    const watch = { description: "a customer complaint" };
    expect(legacyRoutineFromSubscriptions([], watch).eventFilters).toEqual({ watch });
  });

  it("rejects duplicate built-in kinds and unknown source-specific fields", () => {
    expect(
      RoutineSubscriptionsSchema.safeParse([{ kind: "webhook" }, { kind: "webhook" }]).success,
    ).toBe(false);
    expect(
      RoutineSubscriptionsSchema.safeParse([{ kind: "git", where: { unknownField: ["x"] } }])
        .success,
    ).toBe(false);
  });

  it("accepts multi-field CI git filters covering repository, event, workflow, trigger, branch, action, and result", () => {
    const gitFilter = {
      where: {
        repository: ["acme/app"],
        event: ["workflow_run"],
        workflow: [".github/workflows/ci.yml"],
        trigger: ["push"],
        branch: ["main"],
        action: ["completed"],
        result: ["failure", "timed_out"],
      },
    };
    const parsed = RoutineSubscriptionsSchema.safeParse([{ kind: "git", ...gitFilter }]);
    expect(parsed.success).toBe(true);
    expect(legacyRoutineFromSubscriptions(parsed.data!).eventFilters.git).toEqual(gitFilter);
  });

  it("allows CreateRoutineInput with canonical subscriptions alone", () => {
    const parsed = CreateRoutineInput.safeParse({
      botId: "bot-1",
      name: "Webhook handler",
      prompt: "Handle incoming event",
      subscriptions: [{ kind: "webhook", where: { "data.type": ["invoice.paid"] } }],
    });
    expect(parsed.success).toBe(true);
  });

  it("ignores overridden legacy trigger flags when subscriptions is empty and still validates watch filters", () => {
    expect(
      CreateRoutineInput.safeParse({
        botId: "bot-1",
        name: "No effective trigger",
        prompt: "Never runs",
        webhookEnabled: true,
        subscriptions: [],
      }).success,
    ).toBe(false);

    expect(
      CreateRoutineInput.safeParse({
        botId: "bot-1",
        name: "Invalid watch filter",
        prompt: "Watch page",
        subscriptions: [],
        watch: { kind: "http", url: "https://example.com/status" },
        eventFilters: { watch: { where: { status: ["down"] } } },
      }).success,
    ).toBe(false);
  });

  it("validates and deduplicates app trigger subscriptions", () => {
    expect(
      RoutineSubscriptionsSchema.safeParse([
        {
          kind: "app",
          provider: "gmail",
          app: "gmail",
          event: "message.received",
          accountId: "acc-1",
          where: { from: ["billing@acme.test"] },
        },
        {
          kind: "app",
          provider: "gmail",
          app: "gmail",
          event: "message.received",
          accountId: "acc-2",
        },
      ]).success,
    ).toBe(true);

    expect(
      RoutineSubscriptionsSchema.safeParse([
        {
          kind: "app",
          provider: "gmail",
          app: "gmail",
          event: "message.received",
          accountId: "acc-1",
        },
        {
          kind: "app",
          provider: "gmail",
          app: "gmail",
          event: "message.received",
          accountId: "acc-1",
        },
      ]).success,
    ).toBe(false);
  });
});
