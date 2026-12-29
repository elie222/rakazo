import { describe, expect, it, vi } from "vitest";
import { DefaultModelsPatchSchema, updateDefaultModels } from "./run-tools-default-models.js";

function makeCtx(options: { ownerStartedRun?: boolean; executionId?: string } = {}) {
  const finish = vi.fn((value: unknown) => value);
  return {
    ctx: {
      deps: { prisma: {}, events: {} },
      run: { userId: "user-1", spaceId: "space-1" },
      source: { ownerStartedRun: options.ownerStartedRun ?? true },
    } as never,
    call: {
      name: "update_default_models",
      args: {},
      executionId: options.executionId ?? "exec-1",
      finish,
    } as never,
    finish,
  };
}

describe("update_default_models", () => {
  it("refuses runs that were not started by the user", async () => {
    const { ctx, call, finish } = makeCtx({ ownerStartedRun: false });
    await updateDefaultModels(ctx, call);
    expect(finish).toHaveBeenCalledWith({
      error: "Default models change only in a chat the user started.",
    });
  });

  it("refuses unknown keys", async () => {
    const { ctx, call, finish } = makeCtx();
    (call as unknown as { args: Record<string, unknown> }).args = { bogus: true };
    await updateDefaultModels(ctx, call);
    expect(finish).toHaveBeenCalledWith({
      error: "Unsupported default model fields: bogus.",
    });
  });

  it("refuses writes from a subagent helper execution", async () => {
    const { ctx, call, finish } = makeCtx({
      executionId: JSON.stringify(["pi-tool", "helper-1", "call-1"]),
    });
    (call as unknown as { args: Record<string, unknown> }).args = { clear_backups: true };
    await updateDefaultModels(ctx, call);
    expect(finish).toHaveBeenCalledWith({
      error: "Helpers cannot change default models.",
    });
  });

  it("validates primary, thinking_level, backups, and clear_backups", () => {
    expect(DefaultModelsPatchSchema.safeParse({}).success).toBe(true);
    expect(
      DefaultModelsPatchSchema.safeParse({
        primary: { provider: "openai", model: "gpt-4.1", thinking_level: "high" },
        backups: [{ provider: "anthropic", model: "claude-sonnet-4" }],
        clear_backups: false,
      }).success,
    ).toBe(true);
    expect(
      DefaultModelsPatchSchema.safeParse({
        primary: { provider: "", model: "gpt-4.1" },
      }).success,
    ).toBe(false);
  });
});
