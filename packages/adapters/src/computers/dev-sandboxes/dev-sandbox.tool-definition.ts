import type { ConnectorTool } from "@rakazo/adapter-kit";
import { DevSandboxSizeSchema } from "@rakazo/contracts";

export const DEV_SANDBOX_TOOL = "sandbox";
const DEV_SANDBOX_SIZE_OPTIONS = [...DevSandboxSizeSchema.options];

export const devSandboxToolDefinition: ConnectorTool = {
  name: DEV_SANDBOX_TOOL,
  description:
    "Manage isolated, disposable Linux sandboxes and reusable project templates for dev work (clean checkouts, parallel branches/PRs, builds, tests) instead of juggling git worktrees or cluttering this bot's persistent computer. Unlike `shell` (which runs on this bot's own persistent computer with its home files and browser), dev sandboxes are ephemeral, run without saved bot credentials, default to `small` size, and auto-sleep when idle. Use `save_template` to freeze a clean configured sandbox (never leave secrets on disk) into a named template so future sandboxes start warm. Actions: `create`, `exec`, `list`, `delete`, `save_template`, `delete_template`.",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["create", "exec", "list", "delete", "save_template", "delete_template"],
        description: "Operation to perform.",
      },
      sandbox_id: {
        type: "string",
        description: "Dev sandbox id (required for `exec`, `delete`, `save_template`).",
      },
      name: {
        type: "string",
        description:
          "Optional label for `create`, or template slug (1-40 lowercase letters, digits, hyphens) for `save_template` and `delete_template`.",
      },
      template: {
        type: "string",
        description: "Optional template slug to boot from in `create`.",
      },
      size: {
        type: "string",
        enum: DEV_SANDBOX_SIZE_OPTIONS,
        description:
          "Machine size for `create` (defaults to the template's default size, or `small`). Only increase when a workload needs more CPU/RAM.",
      },
      default_size: {
        type: "string",
        enum: DEV_SANDBOX_SIZE_OPTIONS,
        description:
          "Default machine size recorded on a template in `save_template` (defaults to `small`).",
      },
      description: {
        type: "string",
        description: "Short summary of what the template contains (`save_template`).",
      },
      replace: {
        type: "boolean",
        description:
          "Required as `true` in `save_template` to update an existing template with the same name.",
      },
      command: {
        type: "string",
        description: "Bash command to run inside the dev sandbox (`exec`).",
      },
      cwd: {
        type: "string",
        description: "Optional working directory inside the dev sandbox (`exec`).",
      },
      timeout_seconds: {
        type: "number",
        description: "Optional command timeout in seconds (`exec`).",
      },
    },
    required: ["action"],
  },
};
