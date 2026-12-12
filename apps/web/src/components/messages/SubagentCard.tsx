import { Trans, useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type { ThreadMessage } from "@rakazo/contracts";
import { helperCardState } from "@rakazo/core";
import {
  Badge,
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Spinner,
} from "@rakazo/ui-web";
import { ChevronRight, Square } from "lucide-react";
import { useState } from "react";
import { useTaskThreads } from "../../pages/shell/chat/tasks/task-model";
import { TaskThreadRow } from "../../pages/shell/chat/tasks/task-rows";
import { IconTooltip } from "../IconTooltip";

type SubagentBlock = Extract<ThreadMessage["blocks"][number], { kind: "subagent" }>;

// Keep the disclosure open when a saved card replaces its live row.
const openHelpers = new Set<string>();

/**
 * A subagent's inline disclosure row. Stays as a quiet single line (name + status) like tool
 * activity, expanding on click to show the task and progress or result.
 */
export function SubagentCard({
  block,
  taskId,
  onStop,
}: {
  block: SubagentBlock;
  taskId: string;
  onStop?: () => Promise<unknown>;
}) {
  const { t } = useLingui();
  const [open, setOpen] = useState(() => openHelpers.has(taskId));
  const [stopping, setStopping] = useState(false);
  const running = block.status === "running";
  const { stopped, failed, body } = helperCardState(block);
  const threads = useTaskThreads();
  const task = threads?.tasks.get(taskId);
  if (task) {
    if (task.run === "stopped" || (task.root && threads?.layout.byRequest.has(task.root.id)))
      return null;
    return <TaskThreadRow tasks={[task]} />;
  }

  return (
    <div data-testid="subagent-card" className="w-[420px] max-w-full ps-1">
      <Collapsible
        open={open}
        onOpenChange={(next) => {
          if (next) openHelpers.add(taskId);
          else openHelpers.delete(taskId);
          setOpen(next);
        }}
      >
        <div className="flex items-center gap-1.5">
          <CollapsibleTrigger className="flex min-h-7 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md py-0.5 pe-1 text-start outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background">
            {running ? (
              <Spinner
                className="size-3.5 shrink-0 text-muted-foreground motion-reduce:animate-none"
                aria-hidden
              />
            ) : (
              <ChevronRight
                data-testid="subagent-chevron"
                aria-hidden
                size={14}
                strokeWidth={1.8}
                className={`shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none ${
                  open ? "rotate-90" : ""
                }`}
              />
            )}
            <span
              className={`min-w-0 truncate text-body-sm font-medium ${
                running ? "text-foreground" : "text-muted-foreground"
              }`}
              dir="auto"
            >
              {block.name}
            </span>
            <Badge
              variant="secondary"
              className={
                failed
                  ? "shrink-0 bg-destructive/15 text-destructive"
                  : "shrink-0 bg-transparent px-0 font-normal text-muted-foreground"
              }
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
            {running ? (
              <ChevronRight
                data-testid="subagent-chevron"
                aria-hidden
                size={14}
                strokeWidth={1.8}
                className={`ms-auto shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none ${
                  open ? "rotate-90" : ""
                }`}
              />
            ) : null}
          </CollapsibleTrigger>
          {running && onStop ? (
            <IconTooltip label={t`Stop`}>
              <Button
                variant="ghost"
                size="icon-xs"
                className="shrink-0 text-muted-foreground hover:text-foreground"
                aria-label={t`Stop`}
                disabled={stopping}
                onClick={() => {
                  setStopping(true);
                  // The row settles from the chat's events once the helper stops.
                  onStop().catch(() => setStopping(false));
                }}
              >
                <Square className="size-3 fill-current" aria-hidden />
              </Button>
            </IconTooltip>
          ) : null}
        </div>
        <CollapsibleContent>
          <div className="ms-[7px] mt-1 space-y-2 border-s border-border ps-3 pb-1">
            <div
              data-testid="subagent-task"
              className="text-body-sm text-muted-foreground wrap-anywhere"
              dir="auto"
            >
              {block.task}
            </div>
            {body ? (
              <div
                data-testid="subagent-body"
                className="text-body-sm leading-[1.5] text-foreground/80"
              >
                <ChatMarkdown streaming={running}>{body}</ChatMarkdown>
              </div>
            ) : null}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}
