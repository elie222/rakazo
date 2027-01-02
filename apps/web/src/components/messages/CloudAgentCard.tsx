import { Plural, Trans } from "@lingui/react/macro";
import { useExternalLinkOpener } from "@rakazo/chat-ui/web";
import type { MessageBlock } from "@rakazo/contracts";
import { cloudAgentHttpsUrl } from "@rakazo/core";
import { Badge } from "@rakazo/ui-web";
import type { MouseEvent } from "react";
import { BuiCard } from "../ai/primitives";

export function CloudAgentCard({
  block,
}: {
  block: Extract<MessageBlock, { kind: "cloud_agent" }>;
}) {
  const { open, dialog } = useExternalLinkOpener();
  const prHref = cloudAgentHttpsUrl(block.prUrl);
  const agentHref = cloudAgentHttpsUrl(block.url);
  const href = prHref ?? agentHref;
  const hold = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 && event.button !== 1) return;
    event.preventDefault();
    open(event.currentTarget.href);
  };
  const content = (
    <BuiCard
      className="flex w-80 max-w-full flex-col gap-2 border border-border px-4 py-3 text-body text-foreground"
      data-testid="cloud-agent-card"
    >
      <div className="flex items-start justify-between gap-3">
        <span className="min-w-0 font-medium wrap-anywhere" dir="auto">
          {block.title}
        </span>
        <Badge
          variant="secondary"
          className={
            block.status === "failed"
              ? "text-destructive"
              : block.status === "finished"
                ? "text-success"
                : "text-muted-foreground"
          }
        >
          {block.status === "running" ? (
            <Trans>running</Trans>
          ) : block.status === "finished" ? (
            <Trans>finished</Trans>
          ) : block.status === "cancelled" ? (
            <Trans>cancelled</Trans>
          ) : block.status === "expired" ? (
            <Trans>expired</Trans>
          ) : (
            <Trans>failed</Trans>
          )}
        </Badge>
      </div>
      {prHref ? (
        <span className="text-muted-foreground">
          <Trans>Pull request</Trans>
        </span>
      ) : block.branch ? (
        <span className="wrap-anywhere text-muted-foreground" dir="auto">
          {block.branch}
        </span>
      ) : null}
    </BuiCard>
  );
  const missing = block.missingFiles;
  return (
    <>
      {href ? (
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          className="block max-w-full no-underline"
          onClick={hold}
          onAuxClick={hold}
        >
          {content}
        </a>
      ) : (
        content
      )}
      {missing ? (
        <div className="mt-1 w-80 max-w-full px-4 text-label text-muted-foreground">
          <Plural
            value={missing.length}
            _0="Any files it made could not be copied"
            one="# file could not be copied"
            other="# files could not be copied"
          />
          <div className="line-clamp-3 wrap-anywhere" dir="auto">
            {missing.join(", ")}
          </div>
          {agentHref ? (
            <a
              href={agentHref}
              target="_blank"
              rel="noreferrer"
              className="text-foreground underline"
              onClick={hold}
              onAuxClick={hold}
            >
              <Trans>Open agent</Trans>
            </a>
          ) : null}
        </div>
      ) : null}
      {dialog}
    </>
  );
}
