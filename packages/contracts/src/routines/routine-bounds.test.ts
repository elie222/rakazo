import { describe, expect, it } from "vitest";
import { appContract } from "../rpc/app-contract.js";
import {
  CreateRoutineInput,
  ROUTINE_CRON_MAX_LENGTH,
  ROUTINE_CRONS_MAX,
  ROUTINE_PROMPT_MAX_LENGTH,
} from "./routine.js";

describe("routine instruction bounds", () => {
  const update = appContract.routines.update["~orpc"].inputSchema!;
  const create = { botId: "bot-1", name: "Daily", prompt: "Check", crons: ["0 9 * * *"] };

  it("caps the routine prompt on create", () => {
    const atMax = { ...create, prompt: "x".repeat(ROUTINE_PROMPT_MAX_LENGTH) };
    const overMax = { ...create, prompt: "x".repeat(ROUTINE_PROMPT_MAX_LENGTH + 1) };
    expect(CreateRoutineInput.safeParse(atMax).success).toBe(true);
    expect(CreateRoutineInput.safeParse(overMax).success).toBe(false);
  });

  it("still saves an existing routine whose prompt or schedules predate the create caps", () => {
    // As with name: the editor resends the stored values on every save, so update must not
    // lock a rename or toggle behind rewriting content that was accepted when it was saved.
    const longPrompt = {
      routineId: "routine-1",
      prompt: "x".repeat(ROUTINE_PROMPT_MAX_LENGTH + 1),
    };
    expect(update.safeParse(longPrompt).success).toBe(true);
    const many = Array.from({ length: ROUTINE_CRONS_MAX + 1 }, () => "0 9 * * *");
    expect(update.safeParse({ routineId: "routine-1", crons: many }).success).toBe(true);
    const longCron = { routineId: "routine-1", crons: ["x".repeat(ROUTINE_CRON_MAX_LENGTH + 1)] };
    expect(update.safeParse(longCron).success).toBe(true);
  });

  it("caps cron count and length on create", () => {
    const atMax = Array.from({ length: ROUTINE_CRONS_MAX }, () => "0 9 * * *");
    const overMax = [...atMax, "0 10 * * *"];
    expect(CreateRoutineInput.safeParse({ ...create, crons: atMax }).success).toBe(true);
    expect(CreateRoutineInput.safeParse({ ...create, crons: overMax }).success).toBe(false);
    const longCron = ["x".repeat(ROUTINE_CRON_MAX_LENGTH + 1)];
    expect(CreateRoutineInput.safeParse({ ...create, crons: longCron }).success).toBe(false);
  });
});
