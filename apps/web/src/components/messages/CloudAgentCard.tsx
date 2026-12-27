import { Trans } from "@lingui/react/macro";
import { useExternalLinkOpener } from "@rakazo/chat-ui/web";
import type { MessageBlock } from "@rakazo/contracts";
import { cloudAgentHttpsUrl } from "@rakazo/core";
import { Badge } from "@rakazo/ui-web";
import type { MouseEvent } from "react";
import { Suspense } from "react";
import { lazyComponent } from "../../lib/platform/preload-recovery";
import { BuiCard } from "../ai/primitives";

const CloudAgentMissingFiles = lazyComponent(() =>
  import("./CloudAgentMissingFiles").then((module) => module.CloudAgentMissingFiles),
);

export function CloudAgentCard({
  block,
}: {
  block: Extract<MessageBlock, { kind: "cloud_agent" }>;
}) {
  const { open, dialog } = useExternalLinkOpener();
  const prHref = cloudAgentHttpsUrl(block.prUrl);
  const href = prHref ?? cloudAgentHttpsUrl(block.url);
  const hold = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 && event.button !== 1) return;
    event.preventDefault();
    open(event.currentTarget.href);
  };
  const content = (
    <div className="flex flex-col gap-2 px-4 py-3">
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
    </div>
  );
  return (
    <>
      <BuiCard
        className="w-80 max-w-full border border-border text-body text-foreground"
        data-testid="cloud-agent-card"
      >
        {href ? (
          <a
            href={href}
            target="_blank"
            rel="noreferrer"
            className="block no-underline"
            onClick={hold}
            onAuxClick={hold}
          >
            {content}
          </a>
        ) : (
          content
        )}
        {block.missingFiles ? (
          // As tall as one line of names, so its arrival does not move the chat.
          <Suspense fallback={<div className="h-25 border-t border-border" />}>
            <CloudAgentMissingFiles
              missingFiles={block.missingFiles}
              href={cloudAgentHttpsUrl(block.url)}
              onOpen={hold}
            />
          </Suspense>
        ) : null}
      </BuiCard>
      {dialog}
    </>
  );
}
