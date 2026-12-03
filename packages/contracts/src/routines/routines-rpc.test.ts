import { describe, expect, it } from "vitest";
import { AccountExportRecordSchema } from "../account/account-export.js";
import { appContract } from "../rpc/app-contract.js";
import { CreateRoutineInput, ROUTINE_EVENT_CONTAINS_NEEDS_EVENT } from "./routine.js";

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

describe("the words that limit which events start a routine", () => {
  const update = appContract.routines.update["~orpc"].inputSchema!;
  const webhook = { botId: "bot-1", name: "Triage", prompt: "Check", webhookEnabled: true };

  it("trims them and refuses blanks, long phrases and more than ten", () => {
    expect(CreateRoutineInput.parse({ ...webhook, eventContains: [" invoice "] })).toMatchObject({
      eventContains: ["invoice"],
    });
    expect(CreateRoutineInput.safeParse({ ...webhook, eventContains: [" "] }).success).toBe(false);
    expect(
      CreateRoutineInput.safeParse({ ...webhook, eventContains: ["x".repeat(201)] }).success,
    ).toBe(false);
    const eleven = Array.from({ length: 11 }, (_, index) => `word ${index}`);
    expect(update.safeParse({ routineId: "routine-1", eventContains: eleven }).success).toBe(false);
  });

  it("holds an exported routine to the same limits", () => {
    const exported = (eventContains: string[]) =>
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
        eventContains,
        modelProvider: null,
        modelId: null,
        thinkingLevel: null,
        watch: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      }).success;
    expect(exported(["invoice"])).toBe(true);
    expect(exported(["x".repeat(201)])).toBe(false);
    expect(exported(Array.from({ length: 11 }, (_, index) => `word ${index}`))).toBe(false);
  });

  it("refuses them on a routine that no event starts", () => {
    const scheduled = { botId: "bot-1", name: "Daily", prompt: "Check", crons: ["0 9 * * *"] };
    const result = CreateRoutineInput.safeParse({ ...scheduled, eventContains: ["invoice"] });
    expect(result.error?.issues[0]).toMatchObject({
      message: ROUTINE_EVENT_CONTAINS_NEEDS_EVENT,
      path: ["eventContains"],
    });
    expect(CreateRoutineInput.parse(scheduled).eventContains).toEqual([]);
  });
});
