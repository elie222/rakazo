import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { bestEffort } from "@rakazo/logging/best-effort";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@rakazo/ui-web";
import { cn } from "@rakazo/ui-web/lib/utils";
import { Download } from "lucide-react";
import type { ReactNode } from "react";
import { useRef } from "react";

/** Wraps a rendered avatar so right-clicking offers a Download option. */
export function AvatarDownloadMenu({
  name,
  disabled,
  className,
  children,
}: {
  name?: string;
  disabled?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const containerRef = useRef<HTMLSpanElement>(null);
  return (
    <ContextMenu disabled={disabled}>
      <ContextMenuTrigger
        onContextMenu={(event) => event.stopPropagation()}
        render={<span ref={containerRef} className={cn("inline-flex shrink-0", className)} />}
      >
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent aria-label={t`Avatar actions`}>
        <ContextMenuItem
          onClick={() => {
            const root = containerRef.current;
            void bestEffort(
              "download avatar",
              import("./avatar-download").then(({ downloadAvatarFromElement }) => {
                downloadAvatarFromElement(root, name);
              }),
            );
          }}
        >
          <Download />
          <Trans>Download avatar</Trans>
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
