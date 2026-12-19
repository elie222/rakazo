import type { AgentRunRequest } from "@rakazo/adapter-kit";
import {
  WORKSPACE_SAVE_PLAN_TOOL,
  WORKSPACE_WRITE_FILE_TOOL,
} from "../dev-workspace/dev-workspace.tool-definition.js";

export function devTaskScript(prompt: string): NonNullable<AgentRunRequest["script"]> {
  const feedback = /^Review feedback on (\S+) \(.*\):\n[\s\S]*?\n\n(.+)/m.exec(prompt);
  if (feedback) return [{ assistant: `Noted on ${feedback[1]}: ${feedback[2]}`, complete: true }];
  const change = /\bcreate (\S+) containing "([^"\n]+)"/i.exec(prompt);
  if (!change) return [{ assistant: "Which file should this task create?", complete: true }];
  const [, filePath, line] = change;
  if (/^Current plan v\d+ \(approved,/m.test(prompt)) {
    const write = { path: filePath, content: `${line}\n`, summary: `Create ${filePath}` };
    return [
      {
        assistant: `Created ${filePath}. Ready for review.`,
        toolCalls: [{ name: WORKSPACE_WRITE_FILE_TOOL, args: write }],
        complete: true,
      },
    ];
  }
  if (!prompt.includes("No plan saved yet.")) {
    return [{ assistant: "Waiting for you to approve the plan.", complete: true }];
  }
  const checks = /^Available project checks: (.+)$/m.exec(prompt)?.[1]?.split(", ") ?? [];
  const plan = {
    summary: `Create ${filePath} containing "${line}"`,
    steps: [{ id: "1", title: `Create ${filePath}` }],
    write_scope: [filePath],
    named_checks: checks,
  };
  return [
    {
      assistant: "Plan saved for your approval.",
      toolCalls: [{ name: WORKSPACE_SAVE_PLAN_TOOL, args: plan }],
      complete: true,
    },
  ];
}
