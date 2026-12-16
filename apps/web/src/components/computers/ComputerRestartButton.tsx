import { Trans, useLingui } from "@lingui/react/macro";
import type { ComputerStatus } from "@rakazo/contracts";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  toast,
} from "@rakazo/ui-web";
import { Ellipsis } from "lucide-react";
import { useEffect, useState } from "react";
import { useSave } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { ConfirmDialog } from "../ConfirmDialog";

/**
 * Force-restarts this bot's computer: stops it without saving, then boots it again from the last
 * saved workspace. This is the recovery for a computer that is wedged — booting forever, or
 * running with a screen that will not connect — where Stop and Reconnect cannot help.
 */
export function ComputerRestartButton({
  botId,
  computer,
  onChanged,
  variant = "button",
  className,
}: {
  botId: string;
  computer: ComputerStatus | null;
  onChanged: () => Promise<void>;
  variant?: "button" | "menu";
  className?: string;
}) {
  // The computer the user agreed to restart, captured when the dialog opens: a background
  // status refresh must not retarget the confirmation at a replacement computer.
  const [target, setTarget] = useState<{ botId: string; expectedComputerId?: string } | null>(null);
  const { t } = useLingui();
  // The shared status can belong to another bot's open computer; acting on this bot needs its own.
  const canRestart =
    computer !== null &&
    computer.botId === botId &&
    !computer.controlledByOther &&
    !computer.forceRestartUnavailable;
  useEffect(() => {
    setTarget(null);
  }, [botId, computer?.botId, computer?.computerId, canRestart]);
  const targetMatches =
    target !== null &&
    canRestart &&
    target.botId === botId &&
    target.expectedComputerId === computer?.computerId;
  const restart = useSave({
    save: async (_input, rpc) => {
      if (!target || !targetMatches) return;
      await rpc.computer.restart({
        botId: target.botId,
        ...(target.expectedComputerId ? { expectedComputerId: target.expectedComputerId } : {}),
      });
      setTarget(null);
      try {
        await onChanged();
      } catch {
        toast.error(
          t`Computer restarted, but the screen could not refresh. Reconnect to try again.`,
        );
      }
    },
  });
  const pending = restart.pending;

  if (!canRestart) return null;

  const openConfirmation = () => {
    setTarget({
      botId,
      ...(computer.computerId ? { expectedComputerId: computer.computerId } : {}),
    });
    restart.reset();
  };
  const confirmation = (
    <ConfirmDialog
      open={targetMatches}
      onCancel={() => setTarget(null)}
      title={<Trans>Force restart computer?</Trans>}
      description={
        <Trans>
          The computer is stopped and started again. Unsaved work on it is lost, and anything it is
          doing is interrupted.
        </Trans>
      }
      error={restart.error ? errorText(restart.error, t`Could not restart computer`) : null}
      busy={pending}
      confirmDisabled={pending}
      onConfirm={() => {
        if (targetMatches) restart.run();
      }}
      confirmLabel={pending ? <Trans>Restarting…</Trans> : <Trans>Force restart</Trans>}
    />
  );

  if (variant === "menu") {
    return (
      <>
        <DropdownMenu>
          <DropdownMenuTrigger
            aria-label={t`Computer actions`}
            disabled={pending}
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className={className ?? "text-muted-foreground"}
              />
            }
          >
            <Ellipsis aria-hidden className="size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="w-max"
            onKeyDown={(event) => {
              if (event.key === "Escape") event.stopPropagation();
            }}
          >
            <DropdownMenuItem
              onClick={(event) => {
                event.stopPropagation();
                openConfirmation();
              }}
            >
              <Trans>Force restart computer</Trans>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        {confirmation}
      </>
    );
  }

  return (
    <>
      <Button
        variant="outline"
        size="sm"
        disabled={pending}
        onClick={(event) => {
          event.stopPropagation();
          openConfirmation();
        }}
      >
        <Trans>Force restart computer</Trans>
      </Button>
      {confirmation}
    </>
  );
}
