import type { ModelRoleChoice, ModelRoleSettings, ModelRoleUpdate } from "@rakazo/db";
import { accountPreferencesChangesScope, getModelRole, updateModelRole } from "@rakazo/db";
import { z } from "zod";
import { validateBotModelChange } from "../../models/model-selection.js";
import type { RunContext } from "../assembly/run-context.js";
import { isSubagentToolExecution } from "../lifecycle/run-effects.js";
import type { ToolCall } from "./run-tool-gate.js";

const ModelChoiceSchema = z
  .object({
    provider: z.string().trim().min(1),
    model: z.string().trim().min(1),
    thinking_level: z.string().trim().min(1).nullable().optional(),
  })
  .strict();

export const DefaultModelsPatchSchema = z
  .object({
    primary: ModelChoiceSchema.optional(),
    thinking_level: z.string().trim().min(1).nullable().optional(),
    backups: z.array(ModelChoiceSchema).optional(),
    clear_backups: z.boolean().optional(),
  })
  .strict();

function formatRole(role: ModelRoleSettings) {
  return {
    primary: role.primary
      ? {
          provider: role.primary.provider,
          model: role.primary.model,
          thinking_level: role.primary.thinkingLevel ?? null,
        }
      : null,
    backups: role.backups.map((entry) => ({
      provider: entry.provider,
      model: entry.model,
      thinking_level: entry.thinkingLevel ?? null,
    })),
  };
}

function toRoleChoice(entry: z.infer<typeof ModelChoiceSchema>): ModelRoleChoice {
  return {
    provider: entry.provider,
    model: entry.model,
    thinkingLevel: entry.thinking_level ?? null,
  };
}

/**
 * Reads or updates the user's default `main` model role (primary, thinking level,
 * and backup order) in owner-started runs only.
 */
export async function updateDefaultModels(ctx: RunContext, call: ToolCall) {
  const { deps, run, source } = ctx;
  if (!source.ownerStartedRun) {
    return call.finish({ error: "Default models change only in a chat the user started." });
  }
  const parsed = DefaultModelsPatchSchema.safeParse(call.args);
  if (!parsed.success) {
    return call.finish({
      error: parsed.error.issues
        .map((issue) =>
          issue.code === "unrecognized_keys"
            ? `Unsupported default model fields: ${issue.keys.join(", ")}.`
            : `${issue.path.join(".")}: ${issue.message}`,
        )
        .join(" "),
    });
  }
  const { primary, thinking_level, backups, clear_backups } = parsed.data;
  const write =
    primary !== undefined ||
    thinking_level !== undefined ||
    backups !== undefined ||
    clear_backups === true;
  if (write && isSubagentToolExecution(call.executionId)) {
    return call.finish({ error: "Helpers cannot change default models." });
  }

  const target = { scope: "account" as const, userId: run.userId };
  const current = await getModelRole(deps.prisma, target, "main");
  if (!write) return call.finish(formatRole(current));

  const patch: ModelRoleUpdate = {};
  if (primary !== undefined) {
    const check = await validateBotModelChange(deps, {
      userId: run.userId,
      spaceId: run.spaceId,
      provider: primary.provider,
      model: primary.model,
      thinkingLevel: primary.thinking_level ?? null,
      current: current.primary
        ? {
            provider: current.primary.provider,
            model: current.primary.model,
          }
        : undefined,
    });
    if (!check.ok) return call.finish({ error: check.error });
    patch.primary = toRoleChoice(primary);
  } else if (thinking_level !== undefined) {
    if (!current.primary) {
      return call.finish({ error: "Set a primary default model before changing thinking_level." });
    }
    patch.primary = {
      ...current.primary,
      thinkingLevel: thinking_level,
    };
  }

  if (clear_backups) {
    patch.backups = [];
  } else if (backups !== undefined) {
    const nextBackups: ModelRoleChoice[] = [];
    for (const entry of backups) {
      const check = await validateBotModelChange(deps, {
        userId: run.userId,
        spaceId: run.spaceId,
        provider: entry.provider,
        model: entry.model,
        thinkingLevel: entry.thinking_level ?? null,
      });
      if (!check.ok) return call.finish({ error: check.error });
      nextBackups.push(toRoleChoice(entry));
    }
    patch.backups = nextBackups;
  }

  const saved = await updateModelRole(
    deps.prisma,
    { scope: "account", userId: run.userId, spaceId: run.spaceId },
    "main",
    patch,
  );
  await deps.events.publishSpaceChange?.(accountPreferencesChangesScope(run.userId), "preferences");
  return call.finish(formatRole(saved));
}
