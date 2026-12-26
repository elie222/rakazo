import { describe, expect, it } from "vitest";
import { AccountExportRecordSchema } from "../account/account-export.js";
import { appContract } from "../rpc/app-contract.js";
import {
  CreateRoutineInput,
  ROUTINE_EVENT_FILTER_NEEDS_TRACK,
  ROUTINE_EVENT_FILTER_NEEDS_TRIGGER,
  ROUTINE_EVENT_WHERE_MAX,
} from "./routine.js";
import { RoutineSubscriptionsSchema } from "./routine-subscriptions.js";

describe("routine name and instruction bounds", () => {
  const update = appContract.routines.update["~orpc"].inputSchema!;
  const create = { botId: "bot-1", name: "Daily", prompt: "Check", crons: ["0 9 * * *"] };

  it("rejects an empty name on update and a name over 80 characters on create", () => {
    expect(update.safeParse({ routineId: "routine-1", name: "" }).success).toBe(false);
    expect(CreateRoutineInput.safeParse({ ...create, name: "" }).success).toBe(false);
    expect(CreateRoutineInput.safeParse({ ...create, name: "x".repeat(81) }).success).toBe(false);
  });

  it("still saves an existing routine whose name a bot made longer than 80 characters", () => {
    expect(update.safeParse({ routineId: "routine-1", name: "x".repeat(200) }).success).toBe(true);
  });

  it("accepts a name of exactly 80 characters on create", () => {
    expect(CreateRoutineInput.safeParse({ ...create, name: "x".repeat(80) }).success).toBe(true);
  });

  it("rejects an empty instruction on update, as create does", () => {
    expect(CreateRoutineInput.safeParse({ ...create, prompt: "" }).success).toBe(false);
    expect(update.safeParse({ routineId: "routine-1", prompt: "" }).success).toBe(false);
  });

  it("leaves name and instruction optional on update", () => {
    expect(update.safeParse({ routineId: "routine-1", active: false }).success).toBe(true);
    expect(update.parse({ routineId: "routine-1", name: "Renamed" }).prompt).toBeUndefined();
  });
});

describe("the conditions that limit which events start a routine", () => {
  const update = appContract.routines.update["~orpc"].inputSchema!;
  const webhook = { botId: "bot-1", name: "Triage", prompt: "Check", webhookEnabled: true };
  const words = (contains: string[]) => ({ eventFilters: { webhook: { contains } } });

  it("trims words and refuses blanks, long phrases and more than ten", () => {
    expect(CreateRoutineInput.parse({ ...webhook, ...words([" invoice "]) })).toMatchObject(
      words(["invoice"]),
    );
    expect(CreateRoutineInput.safeParse({ ...webhook, ...words([" "]) }).success).toBe(false);
    expect(CreateRoutineInput.safeParse({ ...webhook, ...words(["x".repeat(201)]) }).success).toBe(
      false,
    );
    const eleven = Array.from({ length: 11 }, (_, index) => `word ${index}`);
    expect(update.safeParse({ routineId: "routine-1", ...words(eleven) }).success).toBe(false);
  });

  it("holds an exported routine to the same limits", () => {
    const exported = (eventFilters: unknown) =>
      AccountExportRecordSchema.safeParse({
        type: "routine",
        id: "routine-1",
        botId: "bot-1",
        threadId: null,
        name: "Triage",
        prompt: "Check",
        crons: [],
        timezone: "UTC",
        active: true,
        notify: true,
        messageProvider: "slack",
        eventFilters,
        modelProvider: null,
        modelId: null,
        thinkingLevel: null,
        watch: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      }).success;
    expect(exported({ chat: { contains: ["invoice"] } })).toBe(true);
    expect(exported({ chat: { contains: ["x".repeat(201)] } })).toBe(false);
    expect(exported({ sms: { contains: ["invoice"] } })).toBe(false);
  });

  it("takes a trigger's own field names, any name on a webhook, and at most ROUTINE_EVENT_WHERE_MAX fields", () => {
    const where = (trigger: string, fields: Record<string, string[]>) =>
      CreateRoutineInput.safeParse({
        ...webhook,
        githubEnabled: true,
        eventFilters: { [trigger]: { where: fields } },
      });
    expect(where("git", { branch: [" main "] }).data?.eventFilters).toEqual({
      git: { where: { branch: ["main"] } },
    });
    expect(where("git", { "data.status": ["open"] }).error?.issues[0]?.path).toEqual([
      "eventFilters",
      "git",
      "where",
      "data.status",
    ]);
    expect(where("webhook", { "data.status": ["paid"] }).success).toBe(true);
    expect(where("git", { event: ["workflow_run"] }).success).toBe(true);
    expect(where("git", { label: ["bug"] }).success).toBe(false);
    const tooMany = Object.fromEntries(
      Array.from({ length: ROUTINE_EVENT_WHERE_MAX + 1 }, (_, index) => [`f${index}`, ["x"]]),
    );
    expect(where("webhook", tooMany).success).toBe(false);
    expect(where("webhook", { status: [] }).success).toBe(false);
  });

  it("takes a description of which events count on all but Git and GitHub", () => {
    const described = (trigger: string) =>
      CreateRoutineInput.safeParse({
        ...webhook,
        githubEnabled: true,
        eventFilters: { [trigger]: { description: "a customer complaint" } },
      });
    expect(described("webhook").success).toBe(true);
    expect(described("git").error?.issues[0]?.path).toEqual(["eventFilters", "git", "description"]);
    const app = (name: string) =>
      RoutineSubscriptionsSchema.safeParse([
        {
          kind: "app",
          provider: "composio",
          app: name,
          event: "created",
          accountId: "account-1",
          description: "a customer complaint",
        },
      ]).success;
    expect(app("gmail")).toBe(true);
    expect(app("github")).toBe(false);
  });

  it("lets a change trigger carry a condition only when it compares items or events", () => {
    const watched = (watch: Record<string, unknown>) =>
      CreateRoutineInput.safeParse({
        botId: "bot-1",
        name: "Inbox",
        prompt: "Check",
        watch,
        eventFilters: { watch: { where: { "from.address": ["billing@"] } } },
      });
    expect(watched({ kind: "tool", tool: "mail_search", track: ["id"] }).success).toBe(true);
    expect(watched({ kind: "tool", tool: "mail_search" }).error?.issues[0]?.message).toBe(
      ROUTINE_EVENT_FILTER_NEEDS_TRACK,
    );
    expect(watched({ kind: "http", url: "https://example.com/feed", track: ["id"] }).success).toBe(
      false,
    );
  });

  it("refuses a condition on a trigger the routine does not have", () => {
    const result = CreateRoutineInput.safeParse({
      ...webhook,
      eventFilters: { email: { contains: ["invoice"] } },
    });
    expect(result.error?.issues[0]).toMatchObject({
      message: ROUTINE_EVENT_FILTER_NEEDS_TRIGGER,
      path: ["eventFilters", "email"],
    });
    expect(CreateRoutineInput.parse(webhook).eventFilters).toEqual({});
  });
});
