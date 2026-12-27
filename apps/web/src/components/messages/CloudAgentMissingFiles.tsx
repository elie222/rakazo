import type { CloudAgentMissingFiles as MissingFiles } from "@rakazo/contracts";
import { missingFilesText } from "@rakazo/i18n/missing-files";
import { buttonVariants, cn } from "@rakazo/ui-web";
import type { MouseEvent } from "react";

export function CloudAgentMissingFiles({
  missingFiles,
  href,
  onOpen,
}: {
  missingFiles: MissingFiles;
  /** The agent, where the files still are. */
  href: string | undefined;
  onOpen: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  const missing = missingFilesText(missingFiles);
  return (
    <div
      className="flex flex-col items-start gap-1 border-t border-border px-4 py-3"
      data-testid="cloud-agent-missing-files"
    >
      <span>{missing.label}</span>
      {missing.names ? (
        <span className="line-clamp-3 wrap-anywhere text-muted-foreground" dir="auto">
          {missing.names}
        </span>
      ) : null}
      {href ? (
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          className={cn(buttonVariants({ variant: "link", size: "sm" }), "px-0")}
          onClick={onOpen}
          onAuxClick={onOpen}
        >
          {missing.open}
        </a>
      ) : null}
    </div>
  );
}
