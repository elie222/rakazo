import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import type { ComputerReleaseReason } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";

export function ComputerReleaseActions({
  takeoverRequested,
  size,
  className,
  primaryClassName,
  onRelease,
}: {
  takeoverRequested: boolean;
  /** "rail" is for the phone's rail in landscape: square buttons, one under the other. */
  size: "sm" | "xl" | "rail";
  /** Replaces the outline buttons' colors, such as on the phone's bar over the screen's buttons. */
  className?: string;
  /** Added to the primary I’m done, which keeps its own colors so it stands apart from Skip. */
  primaryClassName?: string;
  onRelease: (reason?: ComputerReleaseReason) => Promise<void>;
}) {
  const rail = size === "rail";
  const buttonSize = rail ? "icon-lg" : size;
  // The rail is too narrow for the full words, so it shows a short one and keeps the full name
  // for screen readers, a long press and hover.
  const named = (label: string) => (rail ? { "aria-label": label, title: label } : {});
  const short = rail ? "px-0 text-label" : "";
  if (!takeoverRequested) {
    return (
      <Button
        type="button"
        variant="outline"
        size={buttonSize}
        className={`${className ?? ""} ${short}`.trim()}
        {...named(t`Exit control`)}
        onClick={() => void onRelease()}
      >
        {rail ? <Trans>Exit</Trans> : <Trans>Exit control</Trans>}
      </Button>
    );
  }
  return (
    <div className={`flex items-center ${rail ? "flex-col gap-2" : "gap-1"}`}>
      <Button
        type="button"
        variant="outline"
        size={buttonSize}
        className={`${className ?? ""} ${short}`.trim()}
        {...named(t`Skip`)}
        onClick={() => void onRelease("skipped")}
      >
        <Trans>Skip</Trans>
      </Button>
      <Button
        type="button"
        size={buttonSize}
        className={`${primaryClassName ?? ""} ${short}`.trim()}
        {...named(t`I’m done`)}
        onClick={() => void onRelease("done")}
      >
        {rail ? <Trans>Done</Trans> : <Trans>I’m done</Trans>}
      </Button>
    </div>
  );
}
