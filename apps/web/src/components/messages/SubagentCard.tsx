import { Trans } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type { ThreadMessage } from "@rakazo/contracts";
import { helperCardState } from "@rakazo/core";
import { Badge, Button, Collapsible, CollapsibleContent, CollapsibleTrigger } from "@rakazo/ui-web";
import { ChevronDown } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTaskThreads } from "../../pages/shell/chat/tasks/task-model";
import { TaskThreadRow } from "../../pages/shell/chat/tasks/task-rows";
import { BuiCard } from "../ai/primitives";

type SubagentBlock = Extract<ThreadMessage["blocks"][number], { kind: "subagent" }>;

// A running helper's live card and the saved message that replaces it have different ids, so
// its row mounts again when the helper finishes. Remember open cards across that.
const openHelpers = new Set<string>();

/**
 * A helper's card. It starts folded to its name, status and one line of the task, so a long
 * brief or report does not fill the chat. The header opens it to the full task and the result
 * or progress.
 */
export function SubagentCard({
  block,
  taskId,
  onStop,
}: {
  block: SubagentBlock;
  taskId: string;
  /** Stops this background helper; absent for a helper inside a turn. */
  onStop?: () => Promise<unknown>;
}) {
  const [open, setOpen] = useState(() => openHelpers.has(taskId));
  const [stopping, setStopping] = useState(false);
  const stopState = useRef<"ready" | "pending" | "unmounted">("ready");
  useEffect(() => {
    stopState.current = "ready";
    return () => {
      stopState.current = "unmounted";
    };
  }, []);
  const running = block.status === "running";
  const { stopped, failed, body } = helperCardState(block);
  // In the chat the helper is a one-line task thread that opens in the side panel.
  const task = useTaskThreads()?.tasks.get(taskId);
  if (task) return <TaskThreadRow task={task} />;
  return (
    <BuiCard
      data-testid="subagent-card"
      className="w-[420px] max-w-full border border-border px-[18px] py-4"
    >
      <Collapsible
        open={open}
        onOpenChange={(next) => {
          if (next) openHelpers.add(taskId);
          else openHelpers.delete(taskId);
          setOpen(next);
        }}
      >
        <CollapsibleTrigger className="block w-full min-w-0 cursor-pointer rounded-md text-start outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card">
          <span className="flex items-center justify-between gap-3">
            <span className="flex min-w-0 flex-1 items-center text-body-lg font-medium text-foreground">
              <span className="truncate" dir="auto">
                {block.name}
              </span>
            </span>
            <Badge
              variant="secondary"
              className={`${running ? "motion-safe:animate-[rkPulse_1.2s_ease-in-out_infinite]" : ""} shrink-0 ${
                failed
                  ? "bg-destructive/15 text-destructive"
                  : running
                    ? "bg-warning/15 text-warning"
                    : stopped
                      ? "bg-muted-foreground/15 text-muted-foreground"
                      : "bg-success/15 text-success"
              }`}
            >
              {running ? (
                <Trans>Running</Trans>
              ) : stopped ? (
                <Trans>Stopped</Trans>
              ) : failed ? (
                <Trans>Failed</Trans>
              ) : (
                <Trans>Completed</Trans>
              )}
            </Badge>
            <ChevronDown
              data-testid="subagent-chevron"
              aria-hidden
              size={14}
              strokeWidth={1.8}
              className={`shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none ${
                open ? "rotate-180" : ""
              }`}
            />
          </span>
          <span
            data-testid="subagent-task"
            className={`mt-2 block text-body text-muted-foreground ${open ? "wrap-anywhere" : "truncate"}`}
            dir="auto"
          >
            {block.task}
          </span>
        </CollapsibleTrigger>
        {running && onStop ? (
          <Button
            variant="outline"
            size="sm"
            className="mt-3"
            disabled={stopping}
            onClick={async () => {
              if (stopState.current !== "ready") return;
              stopState.current = "pending";
              setStopping(true);
              try {
                await onStop();
              } catch {
                // The card remains available to retry.
              } finally {
                if (stopState.current === "pending") {
                  stopState.current = "ready";
                  setStopping(false);
                }
              }
            }}
          >
            <Trans>Stop</Trans>
          </Button>
        ) : null}
        {body ? (
          <CollapsibleContent>
            <div
              data-testid="subagent-body"
              className="mt-2.5 text-body-lg leading-[1.5] text-foreground/75"
            >
              <ChatMarkdown streaming={running}>{body}</ChatMarkdown>
            </div>
          </CollapsibleContent>
        ) : null}
      </Collapsible>
    </BuiCard>
  );
}
