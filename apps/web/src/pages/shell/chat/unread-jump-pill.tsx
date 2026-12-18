import { useLingui } from "@lingui/react/macro";
import type { UnreadJumpPillState } from "@rakazo/core";
import { Button } from "@rakazo/ui-web";
import { ArrowUp } from "lucide-react";

/** Calm floating top-center pill that jumps to the open visit's first unread message. */
export function UnreadJumpPill({
  pill,
  disabled = false,
  onClick,
}: {
  pill: UnreadJumpPillState;
  disabled?: boolean;
  onClick: () => void;
}) {
  const { t } = useLingui();
  if (!pill.visible) return null;

  return (
    <Button
      type="button"
      variant="floating"
      size="sm"
      data-testid="unread-jump-pill"
      aria-label={t`Jump to new messages`}
      disabled={disabled}
      onClick={onClick}
      className="absolute top-14 left-1/2 z-20 -translate-x-1/2 shadow-md transition-[opacity,transform,background-color] duration-200 ease-[cubic-bezier(.22,1,.36,1)] motion-reduce:transition-none"
    >
      <ArrowUp strokeWidth={1.8} aria-hidden="true" />
      <span>{t`New messages`}</span>
    </Button>
  );
}
