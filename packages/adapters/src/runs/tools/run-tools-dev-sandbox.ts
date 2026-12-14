import { DevSandboxSizeSchema } from "@rakazo/contracts";
import { z } from "zod";
import { DEV_SANDBOX_TOOL } from "../../computers/dev-sandboxes/dev-sandbox.tool-definition.js";
import {
  createDevSandboxForBot,
  DevSandboxError,
  deleteDevSandboxForBot,
  deleteDevSandboxTemplate,
  execInDevSandbox,
  listDevSandboxes,
  saveDevSandboxTemplate,
} from "../../computers/dev-sandboxes/dev-sandbox-service.js";
import type { ToolHandlers } from "./run-tool-gate.js";

const SandboxToolArgsSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create"),
    name: z.string().optional(),
    template: z.string().optional(),
    size: DevSandboxSizeSchema.optional(),
  }),
  z.object({
    action: z.literal("exec"),
    sandbox_id: z.string().min(1),
    command: z.string().min(1),
    cwd: z.string().optional(),
    timeout_seconds: z.number().positive().optional(),
  }),
  z.object({
    action: z.literal("list"),
  }),
  z.object({
    action: z.literal("delete"),
    sandbox_id: z.string().min(1),
  }),
  z.object({
    action: z.literal("save_template"),
    sandbox_id: z.string().min(1),
    name: z.string().min(1),
    description: z.string().optional(),
    default_size: DevSandboxSizeSchema.optional(),
    replace: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("delete_template"),
    name: z.string().min(1),
  }),
]);

export const devSandboxTools: ToolHandlers = {
  async [DEV_SANDBOX_TOOL](ctx, call) {
    const parsed = SandboxToolArgsSchema.safeParse(call.args);
    if (!parsed.success) {
      return call.finish({
        error: `Invalid sandbox arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      });
    }
    const input = parsed.data;
    const scope = {
      spaceId: ctx.run.spaceId,
      botId: ctx.bot.id,
      userId: ctx.run.userId,
      threadId: ctx.thread.id,
    };
    const deps = {
      prisma: ctx.deps.prisma,
      sandbox: ctx.deps.sandbox,
      jobs: ctx.deps.jobs,
    };

    try {
      switch (input.action) {
        case "create":
          return call.finish(
            await createDevSandboxForBot(
              deps,
              scope,
              { name: input.name, template: input.template, size: input.size },
              ctx.context,
            ),
          );
        case "exec":
          return call.finish(
            await execInDevSandbox(
              deps,
              scope,
              {
                sandboxId: input.sandbox_id,
                command: input.command,
                cwd: input.cwd,
                timeoutSeconds: input.timeout_seconds,
              },
              ctx.context,
              ctx.secrets,
            ),
          );
        case "list":
          return call.finish(await listDevSandboxes(deps, scope));
        case "delete":
          return call.finish(
            await deleteDevSandboxForBot(deps, scope, input.sandbox_id, ctx.context.signal),
          );
        case "save_template":
          return call.finish(
            await saveDevSandboxTemplate(
              deps,
              scope,
              {
                sandboxId: input.sandbox_id,
                name: input.name,
                description: input.description,
                defaultSize: input.default_size,
                replace: input.replace,
              },
              ctx.context,
            ),
          );
        case "delete_template":
          return call.finish(
            await deleteDevSandboxTemplate(deps, scope, input.name, ctx.context.signal),
          );
      }
    } catch (error) {
      if (error instanceof DevSandboxError) {
        return call.finish({ error: error.message });
      }
      throw error;
    }
  },
};
