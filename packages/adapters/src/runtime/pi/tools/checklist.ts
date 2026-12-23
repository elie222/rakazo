import type { ConnectorTool } from "@rakazo/adapter-kit";
import { containsSecret } from "@rakazo/core";
import type { z } from "zod";
import { checklistArgs, checklistPrompt, checklistReminder } from "./checklist.tool-definition.js";

export function offersChecklist(trigger: string, tools: readonly ConnectorTool[]) {
  return (
    ["user", "routine", "messaging", "follow_up"].includes(trigger) &&
    tools.some((tool) => tool.name === "task_catalog" && !tool.route)
  );
}

export interface ChecklistState {
  items: NonNullable<z.infer<typeof checklistArgs>["items"]>;
  passes: number;
  previousCount?: number;
  lastUpdate?: number;
  actions?: string[];
}

/** Snapshot by replacement so a checkpoint already captured cannot change under it. */
export class RunChecklist {
  constructor(public state: ChecklistState = { items: [], passes: 0 }) {}

  update(args: unknown, secrets: readonly string[], count = 0) {
    const parsed = checklistArgs.safeParse(args);
    if (!parsed.success || containsSecret(parsed.data, [...secrets]))
      return { error: "Invalid checklist" };
    const prior = {
      previousItemsThisRun: this.state.items,
      attemptedTools: this.state.actions ?? [],
    };
    if (!parsed.data.items) return prior;
    this.state = { ...this.state, items: parsed.data.items, lastUpdate: count };
    return { remaining: this.remaining, ...prior };
  }

  /** Refresh the model's working notes in an ongoing tool loop without starting a new turn. */
  reminder(count: number) {
    if (!this.remaining || count - (this.state.lastUpdate ?? 0) < 20) return;
    this.state = { ...this.state, lastUpdate: count };
    return checklistReminder;
  }

  // Keep only tool names. A call can be refused or time out after an external change.
  recordAction(name: string) {
    const actions = this.state.actions ?? [];
    if (actions.length < 32 && !actions.includes(name))
      this.state = { ...this.state, actions: [...actions, name] };
  }

  clear() {
    this.state = { ...this.state, items: [] };
  }

  private get remaining() {
    return this.state.items.filter((item) => item.status === "pending").length;
  }

  get canContinue() {
    const { passes, previousCount } = this.state;
    const count = this.remaining;
    return count > 0 && passes < 2 && (previousCount === undefined || count < previousCount);
  }

  continue() {
    if (!this.canContinue) return;
    this.state = { ...this.state, passes: this.state.passes + 1, previousCount: this.remaining };
    return checklistPrompt;
  }
}
