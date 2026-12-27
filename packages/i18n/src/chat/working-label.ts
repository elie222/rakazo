import { t } from "@lingui/core/macro";
import type { ThreadMessage } from "@rakazo/contracts";
import { toolNameFromLabel } from "@rakazo/core";

/** Calls are recorded when they start. Name the last step without claiming it succeeded. */
export function workingFallback(
  messages: readonly Pick<ThreadMessage, "id" | "blocks">[],
  routine?: string,
) {
  if (routine) return t`Running ${routine}…`;
  const live = messages.findLast((message) => message.id.startsWith("progress:"));
  const block = live?.blocks.findLast((item) => item.kind !== "thinking");
  const step = block?.kind === "steps" ? block.steps.at(-1) : undefined;
  if (!step) return t`Thinking…`;
  const name = toolNameFromLabel(step.label).toLowerCase();
  const count = step.count;
  switch (name) {
    case "web_search":
      return count > 1 ? t`Web searches · ${count}` : t`Last step · Web search`;
    case "web_fetch":
      return count > 1 ? t`Page requests · ${count}` : t`Last step · Web page request`;
    case "browser_navigate":
    case "browser_snapshot":
    case "browser_act":
    case "browser_run":
      return t`Last step · Web browsing`;
    case "read_file":
    case "write_file":
    case "list_files":
      return t`Last step · Files`;
    case "shell":
    case "user_computer_shell":
      return t`Last step · Command`;
    case "set_alarm":
    case "start_timer":
    case "list_alarms":
    case "cancel_alarm":
      return t`Last step · Alarms and timers`;
    default:
      return t`Putting it together`;
  }
}
