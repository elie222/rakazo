import type {
  DevPlanRevision,
  ProjectCheckCommand,
  ProjectPreference,
  TaskPreference,
} from "@rakazo/contracts";

export const DEV_TASK_COMPUTER_DISABLED_REASON =
  "Shared computer and host shell tools are disabled inside development tasks. Use the task workspace tools instead.";

export const DEV_TASK_MEMORY_DISABLED_REASON =
  "Cross-task memory writes and recall are disabled inside development tasks. Ask the user to promote a preference explicitly in the project instead.";

export const DEV_TASK_HELPER_WRITE_DISABLED_REASON =
  "Helpers inside a development task have read-only access to the task workspace and candidate snapshot.";

export const DEV_TASK_BOT_SETTINGS_DISABLED_REASON =
  "Bot settings and global defaults cannot be changed from inside a development task.";

export const DEV_TASK_PLAN_SAVED_NOTE =
  "Plan saved as draft. Wait for the user to approve this plan revision before editing files.";

export function devTaskSystemContext(input: {
  projectName: string;
  repositoryKey: string;
  taskTitle: string;
  taskStatus: string;
  baseRef: string;
  baseCommit: string;
  workspaceGeneration: number;
  isHelper: boolean;
  activePlan: DevPlanRevision | null;
  approvedPlanVersion: number | null;
  approvedWorkspaceGeneration: number | null;
  checkCommands: readonly ProjectCheckCommand[];
  projectPreferences: readonly ProjectPreference[];
  taskPreferences: readonly TaskPreference[];
}): string {
  const lines: string[] = [
    "## Development Task Workspace",
    `Project: ${input.projectName} (${input.repositoryKey})`,
    `Task: ${input.taskTitle} (status: ${input.taskStatus})`,
    `Pinned base: ${input.baseRef} @ ${input.baseCommit.slice(0, 12)} (workspace generation ${input.workspaceGeneration})`,
    input.isHelper
      ? "Access mode: read-only helper snapshot for this task only."
      : "Access mode: task-isolated native executor. Propose or revise a plan with workspace_save_plan before editing files. File edits only succeed after the user approves the current plan revision and within its write scope.",
  ];
  if (input.activePlan) {
    const planApproved =
      input.approvedPlanVersion === input.activePlan.version &&
      input.approvedWorkspaceGeneration === input.workspaceGeneration &&
      input.activePlan.status === "approved";
    lines.push(
      `Current plan v${input.activePlan.version} (${planApproved ? "approved" : input.activePlan.status}, revised by ${input.activePlan.createdByActor}): ${input.activePlan.summary}`,
    );
    if (input.activePlan.planSteps.length > 0) {
      lines.push("Plan steps:");
      for (const [index, step] of input.activePlan.planSteps.entries()) {
        lines.push(
          step.detail
            ? `${index + 1}. ${step.title}: ${step.detail}`
            : `${index + 1}. ${step.title}`,
        );
      }
    }
    if (input.activePlan.writeScope.length > 0) {
      lines.push(`Approved/proposed write scope: ${input.activePlan.writeScope.join(", ")}`);
    }
    if (input.activePlan.namedChecks.length > 0) {
      lines.push(`Planned checks: ${input.activePlan.namedChecks.join(", ")}`);
    }
  } else {
    lines.push(
      "No plan saved yet. Inspect the repository first, then save a plan with workspace_save_plan.",
    );
  }
  if (input.checkCommands.length > 0) {
    lines.push(
      `Available project checks: ${input.checkCommands.map((check) => check.name).join(", ")}`,
    );
  }
  if (input.projectPreferences.length > 0) {
    lines.push("Project preferences (explicitly promoted by user):");
    for (const preference of input.projectPreferences) {
      lines.push(`- ${preference.label}: ${preference.value}`);
    }
  }
  if (input.taskPreferences.length > 0) {
    lines.push("Task-local preference overrides:");
    for (const preference of input.taskPreferences) {
      lines.push(`- ${preference.label}: ${preference.value}`);
    }
  }
  lines.push(
    "Stay strictly within this task's thread and workspace. Do not reference or attempt to read other tasks, direct chats, or shared computers.",
  );
  return lines.join("\n");
}
