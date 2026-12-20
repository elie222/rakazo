import { Trans, useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type { ThreadMessage } from "@rakazo/contracts";
import { helperCardState } from "@rakazo/core";
import { Button, SectionHeading, Spinner } from "@rakazo/ui-web";
import { ChevronRight, GitBranch, Square } from "lucide-react";
import { createContext, use, useState } from "react";
import { IconTooltip } from "../IconTooltip";

export type SubagentBlock = Extract<ThreadMessage["blocks"][number], { kind: "subagent" }>;

export const HelperDetailsContext = createContext<{
  selected?: SubagentBlock;
  toggle: (message: ThreadMessage, block: SubagentBlock) => void;
} | null>(null);

export function HelperStatus({ block }: { block: SubagentBlock }) {
  const { stopped, failed } = helperCardState(block);
  return (
    <span className="shrink-0 text-body-sm text-muted-foreground">
      {block.status === "running" ? (
        <Trans>Running</Trans>
      ) : stopped ? (
        <Trans>Stopped</Trans>
      ) : failed ? (
        <Trans>Failed</Trans>
      ) : (
        <Trans>Completed</Trans>
      )}
    </span>
  );
}

export function HelperDetails({ block }: { block: SubagentBlock }) {
  const { body } = helperCardState(block);
  return (
    <div className="space-y-5 text-body wrap-anywhere">
      <p data-testid="subagent-task" dir="auto">
        {block.task}
      </p>
      {block.activity?.length ? (
        <section>
          <SectionHeading variant="label" className="mb-2">
            <Trans>Activity</Trans>
          </SectionHeading>
          <ol className="space-y-1.5">
            {block.activity.map((step, i) => (
              <li key={i} className="flex items-center gap-2 text-body-sm">
                <span
                  aria-hidden
                  className="size-1.5 shrink-0 rounded-full bg-muted-foreground/50"
                />
                <span dir="auto">{step.label}</span>
                {step.count > 1 ? (
                  <span className="text-muted-foreground">×{step.count}</span>
                ) : null}
              </li>
            ))}
          </ol>
        </section>
      ) : null}
      {body ? (
        <section>
          <SectionHeading variant="label" className="mb-2">
            {block.result ? <Trans>Result</Trans> : <Trans>Progress</Trans>}
          </SectionHeading>
          <div data-testid="subagent-body">
            <ChatMarkdown streaming={block.status === "running"}>{body}</ChatMarkdown>
          </div>
        </section>
      ) : null}
    </div>
  );
}

// A side chat already occupies the panel. Keep its disclosure inside that conversation.
export function SubagentCard({
  block,
  message,
  onStop,
}: {
  block: SubagentBlock;
  message?: ThreadMessage;
  onStop?: () => Promise<unknown>;
}) {
  const { t } = useLingui();
  const context = use(HelperDetailsContext);
  const panel = message && context;
  const [expanded, setExpanded] = useState(false);
  const open = panel ? panel.selected === block : expanded;
  const [stopping, setStopping] = useState(false);
  const running = block.status === "running";
  return (
    <div data-testid="subagent-card" className="w-[420px] max-w-full">
      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={panel && open ? "helper-panel" : undefined}
          onClick={() => (panel && message ? panel.toggle(message, block) : setExpanded(!expanded))}
          className="flex min-h-9 min-w-0 cursor-pointer items-center gap-2 rounded-xl px-2 text-start text-muted-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-muted"
        >
          <GitBranch aria-hidden className="size-4 shrink-0" strokeWidth={1.75} />
          <span dir="auto" className="min-w-0 truncate text-body-sm font-medium text-foreground">
            {block.name}
          </span>
          {running ? (
            <Spinner aria-hidden className="size-3 shrink-0 motion-reduce:animate-none" />
          ) : null}
          <HelperStatus block={block} />
          <ChevronRight
            aria-hidden
            className={`size-3.5 shrink-0 rtl:rotate-180 ${open && !panel ? "rotate-90" : ""}`}
          />
        </button>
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
                onStop().catch(() => setStopping(false));
              }}
            >
              <Square className="size-3 fill-current" aria-hidden />
            </Button>
          </IconTooltip>
        ) : null}
      </div>
      {!panel && open ? (
        <div className="ms-4 border-s ps-4 py-2">
          <HelperDetails block={block} />
        </div>
      ) : null}
    </div>
  );
}
