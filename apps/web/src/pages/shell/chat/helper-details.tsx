import { Trans, useLingui } from "@lingui/react/macro";
import type { ThreadMessage } from "@rakazo/contracts";
import { Button, SectionHeading } from "@rakazo/ui-web";
import { FileText, GitBranch, X } from "lucide-react";
import { useMemo, useState } from "react";
import type { SubagentBlock } from "../../../components/messages/SubagentCard";
import { HelperDetails, HelperStatus } from "../../../components/messages/SubagentCard";
import { PanelHeader } from "../panel-header";
import type { Panel } from "../right-panel-state";

export { HelperDetailsContext } from "../../../components/messages/SubagentCard";

type Selection = Pick<ThreadMessage, "id" | "threadId" | "runId"> & { agentId: string };

// Preserve inline expansion when a live helper is replaced by its saved row.
export function helperRowKey(message: ThreadMessage) {
  const helper = message.blocks.find((block) => block.kind === "subagent");
  return helper && message.runId
    ? JSON.stringify([message.threadId, message.runId, helper.agentId])
    : message.id;
}

export function selectedHelper(messages: readonly ThreadMessage[], selected: Selection) {
  // Live in-turn rows acquire a saved message id. A provider may reuse its call id on later turns.
  const message =
    messages.find(
      (m) => m.threadId === selected.threadId && m.id === selected.id && m.runId === selected.runId,
    ) ??
    (selected.id.startsWith("subagent:") && selected.runId
      ? messages.find(
          (m) =>
            m.threadId === selected.threadId &&
            m.runId === selected.runId &&
            m.blocks.some((b) => b.kind === "subagent" && b.agentId === selected.agentId),
        )
      : undefined);
  return message?.blocks.find(
    (b): b is SubagentBlock => b.kind === "subagent" && b.agentId === selected.agentId,
  );
}

export function useHelperDetails(
  messages: readonly ThreadMessage[] | undefined,
  panel: Panel,
  setPanel: (next: Panel) => void,
  jump: (id: string) => void,
) {
  const [selection, select] = useState<Selection>();
  const selected =
    panel === "helper" && messages && selection ? selectedHelper(messages, selection) : undefined;
  const context = useMemo(
    () => ({
      selected,
      toggle: ({ id, threadId, runId }: ThreadMessage, block: SubagentBlock) => {
        if (selected === block) {
          setPanel(null);
          return;
        }
        select({ id, threadId, runId, agentId: block.agentId });
        setPanel("helper");
      },
    }),
    [selected, setPanel],
  );
  return {
    context,
    panel: selected ? (
      <HelperPanel
        key={selection?.id}
        block={selected}
        close={() => setPanel(null)}
        showFiles={(id) => {
          setPanel(null);
          jump(id);
        }}
      />
    ) : null,
  };
}

function HelperPanel({
  block,
  close,
  showFiles,
}: {
  block: SubagentBlock;
  close: () => void;
  showFiles: (id: string) => void;
}) {
  const { t } = useLingui();
  const { filesMessageId } = block;
  return (
    <section id="helper-panel" data-testid="helper-panel">
      <PanelHeader>
        <div className="flex min-w-0 items-center gap-2">
          <GitBranch aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <SectionHeading as="h2" dir="auto" className="truncate text-body">
            {block.name}
          </SectionHeading>
          <HelperStatus block={block} />
        </div>
        <Button variant="floating" size="icon-lg" aria-label={t`Close panel`} onClick={close}>
          <X className="size-4.5" strokeWidth={1.75} />
        </Button>
      </PanelHeader>
      <HelperDetails block={block} />
      {filesMessageId ? (
        <Button
          className="mt-4"
          variant="ghost"
          size="sm"
          onClick={() => showFiles(filesMessageId)}
        >
          <FileText aria-hidden className="size-4" />
          <Trans>View files in chat</Trans>
        </Button>
      ) : null}
    </section>
  );
}
