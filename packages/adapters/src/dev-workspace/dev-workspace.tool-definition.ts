import type { ConnectorTool } from "@rakazo/adapter-kit";

export const WORKSPACE_LIST_FILES_TOOL = "workspace_list_files";
export const WORKSPACE_READ_FILE_TOOL = "workspace_read_file";
export const WORKSPACE_SEARCH_FILES_TOOL = "workspace_search_files";
export const WORKSPACE_STATUS_TOOL = "workspace_status";
export const WORKSPACE_READ_DIFF_TOOL = "workspace_read_diff";
export const WORKSPACE_SAVE_PLAN_TOOL = "workspace_save_plan";
export const WORKSPACE_WRITE_FILE_TOOL = "workspace_write_file";
export const WORKSPACE_DELETE_FILE_TOOL = "workspace_delete_file";
export const WORKSPACE_RUN_CHECK_TOOL = "workspace_run_check";

export const DEV_WORKSPACE_READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  WORKSPACE_LIST_FILES_TOOL,
  WORKSPACE_READ_FILE_TOOL,
  WORKSPACE_SEARCH_FILES_TOOL,
  WORKSPACE_STATUS_TOOL,
  WORKSPACE_READ_DIFF_TOOL,
]);

export const DEV_WORKSPACE_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  WORKSPACE_SAVE_PLAN_TOOL,
  WORKSPACE_WRITE_FILE_TOOL,
  WORKSPACE_DELETE_FILE_TOOL,
  WORKSPACE_RUN_CHECK_TOOL,
]);

export const DEV_WORKSPACE_ALL_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...DEV_WORKSPACE_READ_ONLY_TOOL_NAMES,
  ...DEV_WORKSPACE_WRITE_TOOL_NAMES,
]);

export const devWorkspaceReadOnlyTools: ConnectorTool[] = [
  {
    name: WORKSPACE_LIST_FILES_TOOL,
    description:
      "List repository-relative files inside this development task's isolated workspace or pinned base commit.",
    inputSchema: {
      type: "object",
      properties: {
        prefix: {
          type: "string",
          description: "Optional repository-relative directory or file prefix to filter results.",
        },
      },
    },
  },
  {
    name: WORKSPACE_READ_FILE_TOOL,
    description:
      "Read a repository-relative file inside this development task's isolated workspace or pinned base commit.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Repository-relative file path.",
        },
        start_line: {
          type: "number",
          description: "Optional 1-based start line.",
        },
        end_line: {
          type: "number",
          description: "Optional 1-based end line.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: WORKSPACE_SEARCH_FILES_TOOL,
    description:
      "Search text inside this development task's isolated workspace or pinned base commit.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Substring to search for.",
        },
        prefix: {
          type: "string",
          description: "Optional repository-relative path prefix.",
        },
      },
      required: ["query"],
    },
  },
  {
    name: WORKSPACE_STATUS_TOOL,
    description:
      "Inspect this development task's pinned base commit, plan approval state, candidate summary, drift status, and recent checks.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: WORKSPACE_READ_DIFF_TOOL,
    description: "Read the exact unified diff of this development task's current candidate.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Optional repository-relative file path to narrow the diff.",
        },
      },
    },
  },
];

export const devWorkspaceWriteTools: ConnectorTool[] = [
  {
    name: WORKSPACE_SAVE_PLAN_TOOL,
    description:
      "Save a revised development plan for user approval before editing files. Revising invalidates prior plan approval.",
    inputSchema: {
      type: "object",
      properties: {
        summary: {
          type: "string",
          description: "Short summary of the proposed change.",
        },
        steps: {
          type: "array",
          description: "Ordered implementation steps.",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              detail: { type: "string" },
            },
            required: ["id", "title"],
          },
        },
        write_scope: {
          type: "array",
          description: "Repository-relative file or directory paths this plan will edit.",
          items: { type: "string" },
        },
        named_checks: {
          type: "array",
          description: "Project named checks to run after editing.",
          items: { type: "string" },
        },
      },
      required: ["summary", "steps", "write_scope"],
    },
  },
  {
    name: WORKSPACE_WRITE_FILE_TOOL,
    description:
      "Write a repository-relative file inside this development task's isolated worktree. Requires an approved current plan whose write scope includes the path.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Repository-relative path within the approved write scope.",
        },
        content: {
          type: "string",
          description: "Full file content to write.",
        },
        summary: {
          type: "string",
          description: "Short note describing the edit.",
        },
      },
      required: ["path", "content"],
    },
  },
  {
    name: WORKSPACE_DELETE_FILE_TOOL,
    description:
      "Delete a repository-relative file inside this development task's isolated worktree. Requires an approved current plan whose write scope includes the path.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Repository-relative path within the approved write scope.",
        },
        summary: {
          type: "string",
          description: "Short note describing the deletion.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: WORKSPACE_RUN_CHECK_TOOL,
    description:
      "Run one of the project's pre-configured named checks against the current candidate in this task's isolated worktree.",
    inputSchema: {
      type: "object",
      properties: {
        check_name: {
          type: "string",
          description: "Exact name of the project check to run.",
        },
      },
      required: ["check_name"],
    },
  },
];
