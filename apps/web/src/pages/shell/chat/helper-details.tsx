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
  const files = selected?.filesMessageId
    ? messages?.find((m) => m.id === selected.filesMessageId && m.threadId === selection?.threadId)
    : undefined;
  return {
    context,
    panel: selected ? (
      <HelperPanel
        key={selection?.id}
        block={selected}
        files={files}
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
  files,
  close,
  showFiles,
}: {
  block: SubagentBlock;
  files?: ThreadMessage;
  close: () => void;
  showFiles: (id: string) => void;
}) {
  const { t } = useLingui();
  return (
    <section data-testid="helper-panel">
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
      {files ? (
        <section className="mt-5">
          <SectionHeading variant="label" className="mb-2">
            <Trans>Files</Trans>
          </SectionHeading>
          {files.blocks.map((file, i) =>
            file.kind === "file" || file.kind === "image" ? (
              <Button
                key={i}
                className="max-w-full"
                variant="ghost"
                size="sm"
                onClick={() => showFiles(files.id)}
              >
                <FileText aria-hidden className="size-4" />
                <span className="truncate" dir="auto">
                  {file.name}
                </span>
              </Button>
            ) : null,
          )}
        </section>
      ) : null}
    </section>
  );
}
