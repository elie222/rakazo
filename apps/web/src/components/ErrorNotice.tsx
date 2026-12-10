import { Trans } from "@lingui/react/macro";
import type { ReactNode } from "react";
import type { ErrorDetails } from "../lib/query/user-error";
import { Notice } from "./Notice";

/** Inline failures stay brief; documented recovery instructions open only on request. */
export function ErrorNotice({
  error,
  className,
  children,
}: {
  error: ErrorDetails;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <Notice tone="error" className={className}>
      <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span>{error.message}</span>
        {error.helpUrl ? (
          <a href={error.helpUrl} target="_blank" rel="noopener noreferrer" className="underline">
            <Trans>Troubleshoot</Trans>
          </a>
        ) : null}
        {children}
      </span>
    </Notice>
  );
}
