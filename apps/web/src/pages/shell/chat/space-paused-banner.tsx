import { Trans, useLingui } from "@lingui/react/macro";
import { Button, toast } from "@rakazo/ui-web";
import { CirclePause } from "lucide-react";
import { useState } from "react";
import { errorText } from "../../../lib/query/user-error";

/**
 * The slim banner over the chat while the Space is paused: what stopped, and, for its owner, the
 * way back. A member without the right reads that an owner must resume it.
 */
export function SpacePausedBanner({
  canResume = false,
  onResume,
}: {
  /** Only a Space owner can resume the Space. */
  canResume?: boolean;
  /** Resolves once the Space runs again; a rejection keeps the banner up with the failure shown. */
  onResume?: () => Promise<void>;
}) {
  const { t } = useLingui();
  const [resuming, setResuming] = useState(false);
  const resume = () => {
    if (!onResume || resuming) return;
    setResuming(true);
    onResume().catch((error: unknown) => {
      // The shell may reload on success, so only a failure lets the banner take clicks again.
      toast.error(errorText(error, t`Could not resume space`));
      setResuming(false);
    });
  };
  return (
    <div
      data-testid="space-paused-banner"
      role="status"
      className="flex shrink-0 items-center justify-between gap-3 border-b border-border bg-muted/50 px-3 py-1.5 text-body-sm text-muted-foreground md:px-[22px]"
    >
      <span className="flex min-w-0 items-center gap-2">
        <CirclePause size={15} strokeWidth={1.9} aria-hidden="true" className="shrink-0" />
        <span className="min-w-0 truncate">
          <span className="font-medium text-foreground">
            <Trans>Space paused</Trans>
          </span>{" "}
          <Trans>Routine runs and new replies are stopped.</Trans>
        </span>
      </span>
      {canResume && onResume ? (
        <Button
          variant="secondary"
          size="sm"
          data-testid="space-resume-button"
          disabled={resuming}
          onClick={resume}
        >
          {resuming ? <Trans>Resuming…</Trans> : <Trans>Resume</Trans>}
        </Button>
      ) : null}
    </div>
  );
}
