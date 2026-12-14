import { useExternalLinkOpener } from "@autobots/chat-ui/web";
import type { MessageBlock } from "@autobots/contracts";
import { cloudAgentHttpsUrl } from "@autobots/core";
import { Badge } from "@autobots/ui-web/components/ui/badge";
import { Card, CardContent } from "@autobots/ui-web/components/ui/card";
import { Trans } from "@lingui/react/macro";
import type { MouseEvent } from "react";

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
    if (href) open(href);
  };
  const content = (
    <Card size="sm" className="w-80 max-w-full" data-testid="cloud-agent-card">
      <CardContent className="flex flex-col gap-2">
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
      </CardContent>
    </Card>
  );
  return href ? (
    <>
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
      {dialog}
    </>
  ) : (
    content
  );
}
