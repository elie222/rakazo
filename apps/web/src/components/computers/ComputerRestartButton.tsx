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
import { computerUpdates } from "../../lib/computers/computer-updates";
import { useSave } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { ConfirmDialog } from "../ConfirmDialog";

type RestartRequest = { botId: string; expectedComputerId: string };

/** Restart without a checkpoint. The provider may retain the latest disk, but unsaved work can be lost. */
export function ComputerRestartButton({
  botId,
  computer,
  onChanged,
  variant = "button",
  className,
  restore,
}: {
  botId: string;
  computer: ComputerStatus | null;
  onChanged: () => Promise<void>;
  variant?: "button" | "menu";
  className?: string;
  restore?: { disabled: boolean; onClick: () => void };
}) {
  // The computer the user agreed to restart, captured when the dialog opens: a background
  // status refresh must not retarget the confirmation at a replacement computer.
  const [target, setTarget] = useState<RestartRequest | null>(null);
  const [updateTarget, setUpdateTarget] = useState<string | null>(null);
  const { t } = useLingui();
  // The shared status may be a first-use placeholder or belong to another bot.
  const restartTarget =
    computer?.computerId &&
    computer.botId === botId &&
    !computer.controlledByOther &&
    !computer.forceRestartUnavailable
      ? { botId, expectedComputerId: computer.computerId }
      : null;
  // Update rebuilds with the configured image. Force restart keeps the current one.
  const canOfferUpdate =
    Boolean(computer?.computerId) &&
    computer?.botId === botId &&
    computer.canUpdate &&
    !computer.controlledByOther &&
    !computer.runsOnUserMachine;
  const activeTarget =
    target !== null &&
    restartTarget !== null &&
    target.botId === restartTarget.botId &&
    target.expectedComputerId === restartTarget.expectedComputerId
      ? target
      : null;
  useEffect(() => {
    if (target !== null && activeTarget === null) setTarget(null);
  }, [target, activeTarget]);
  // Keep the pending request locked even if the control temporarily disappears.
  const restart = useSave<RestartRequest>({
    save: async (request, rpc) => {
      await rpc.computer.restart(request);
      setTarget((current) => (current === request ? null : current));
      try {
        await onChanged();
      } catch {
        toast.error(
          t`Computer restarted, but the screen could not refresh. Reconnect to try again.`,
        );
      }
    },
  });
  const update = useSave({
    save: async (_input, rpc) => {
      await computerUpdates.start(botId, "update", (id) => rpc.computer.update({ botId: id }));
      setUpdateTarget(null);
      try {
        await onChanged();
      } catch {
        toast.error(t`Computer updated, but the screen could not refresh. Reconnect to try again.`);
      }
    },
  });
  const pending = restart.pending || update.pending;

  if (!restartTarget && !restore && !canOfferUpdate) return null;

  const openConfirmation = () => {
    setTarget(restartTarget);
    restart.reset();
  };
  const confirmation = activeTarget ? (
    <ConfirmDialog
      onCancel={() => setTarget(null)}
      title={<Trans>Force restart computer?</Trans>}
      description={
        <Trans>
          Restarting interrupts work and loses unsaved changes. If the computer is gone, only the
          last saved workspace can be restored.
        </Trans>
      }
      error={restart.error ? errorText(restart.error, t`Could not restart computer`) : null}
      busy={pending}
      onConfirm={() => restart.run(activeTarget)}
      confirmLabel={restart.pending ? <Trans>Restarting…</Trans> : <Trans>Force restart</Trans>}
    />
  ) : null;
  const updateConfirmation =
    updateTarget === botId && canOfferUpdate ? (
      <ConfirmDialog
        variant="default"
        onCancel={() => setUpdateTarget(null)}
        title={<Trans>Update computer?</Trans>}
        description={
          <Trans>The computer saves its workspace and rebuilds with the configured image.</Trans>
        }
        error={update.error ? errorText(update.error, t`Could not update computer`) : null}
        busy={update.pending}
        onConfirm={() => update.run()}
        confirmLabel={update.pending ? <Trans>Updating…</Trans> : <Trans>Update</Trans>}
      />
    ) : null;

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
            {canOfferUpdate ? (
              <DropdownMenuItem
                onClick={(event) => {
                  event.stopPropagation();
                  setTarget(null);
                  update.reset();
                  setUpdateTarget(botId);
                }}
              >
                <Trans>Update computer</Trans>
              </DropdownMenuItem>
            ) : null}
            {restartTarget ? (
              <DropdownMenuItem
                onClick={(event) => {
                  event.stopPropagation();
                  openConfirmation();
                }}
              >
                <Trans>Force restart computer</Trans>
              </DropdownMenuItem>
            ) : null}
            {restore ? (
              <DropdownMenuItem disabled={restore.disabled} onClick={restore.onClick}>
                <Trans>Restore last save</Trans>
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
        {confirmation}
        {updateConfirmation}
      </>
    );
  }

  if (!restartTarget) return null;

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
      {updateConfirmation}
    </>
  );
}
