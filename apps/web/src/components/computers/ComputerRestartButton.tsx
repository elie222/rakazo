import { Trans, useLingui } from "@lingui/react/macro";
import type { ComputerStatus } from "@rakazo/contracts";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  toast,
} from "@rakazo/ui-web";
import { Ellipsis } from "lucide-react";
import { useEffect, useState } from "react";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { ConfirmDialog } from "../ConfirmDialog";

type ComputerTargetRequest = { botId: string; expectedComputerId: string };

/**
 * Restart without a checkpoint, or (in the actions menu) permanently erase the computer.
 * The provider may retain the latest disk on restart, but unsaved work can be lost.
 */
export function ComputerRestartButton({
  botId,
  computer,
  onChanged,
  variant = "button",
  allowRestart = true,
  className,
  restore,
}: {
  botId: string;
  computer: ComputerStatus | null;
  onChanged: () => Promise<void>;
  variant?: "button" | "menu";
  allowRestart?: boolean;
  className?: string;
  restore?: { disabled: boolean; onClick: () => void };
}) {
  // The computer the user agreed to act on, captured when the dialog opens: a background
  // status refresh must not retarget the confirmation at a replacement computer.
  const [target, setTarget] = useState<ComputerTargetRequest | null>(null);
  const [pendingEraseTarget, setPendingEraseTarget] = useState<ComputerTargetRequest | null>(null);
  const { t } = useLingui();
  const queries = useSpaceQueries();
  // The shared status may be a first-use placeholder or belong to another bot.
  const ownComputerTarget =
    computer?.computerId && computer.botId === botId && !computer.controlledByOther
      ? { botId, expectedComputerId: computer.computerId }
      : null;
  const restartTarget =
    allowRestart && ownComputerTarget && !computer?.forceRestartUnavailable
      ? ownComputerTarget
      : null;
  const eraseTarget =
    variant === "menu" && ownComputerTarget && computer?.canErase ? ownComputerTarget : null;
  const activeTarget =
    target !== null &&
    restartTarget !== null &&
    target.botId === restartTarget.botId &&
    target.expectedComputerId === restartTarget.expectedComputerId
      ? target
      : null;
  const activeEraseTarget =
    pendingEraseTarget !== null &&
    eraseTarget !== null &&
    pendingEraseTarget.botId === eraseTarget.botId &&
    pendingEraseTarget.expectedComputerId === eraseTarget.expectedComputerId
      ? pendingEraseTarget
      : null;
  useEffect(() => {
    if (target !== null && activeTarget === null) setTarget(null);
  }, [target, activeTarget]);
  useEffect(() => {
    if (pendingEraseTarget !== null && activeEraseTarget === null) setPendingEraseTarget(null);
  }, [pendingEraseTarget, activeEraseTarget]);
  // Keep the pending request locked even if the control temporarily disappears.
  const restart = useSave<ComputerTargetRequest>({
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
  const erase = useSave<ComputerTargetRequest>({
    save: async (request, rpc) => {
      await rpc.computer.erase(request);
      setPendingEraseTarget((current) => (current === request ? null : current));
      toast.success(t`Computer erased`);
      try {
        await onChanged();
      } catch {
        toast.error(t`Computer erased, but the screen could not refresh. Reconnect to try again.`);
      }
    },
    stale: [
      queries.computer.status.queryKey({ input: { botId } }),
      queries.computer.homeVersions.queryKey({ input: { botId } }),
    ],
  });
  const pending = restart.pending || erase.pending;

  if (!restartTarget && !restore && !eraseTarget) return null;

  const openConfirmation = () => {
    setTarget(restartTarget);
    restart.reset();
  };
  const openEraseConfirmation = () => {
    setPendingEraseTarget(eraseTarget);
    erase.reset();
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
      busy={restart.pending}
      onConfirm={() => restart.run(activeTarget)}
      confirmLabel={restart.pending ? <Trans>Restarting…</Trans> : <Trans>Force restart</Trans>}
    />
  ) : null;
  const eraseConfirmation = activeEraseTarget ? (
    <ConfirmDialog
      onCancel={() => setPendingEraseTarget(null)}
      title={<Trans>Erase computer?</Trans>}
      description={
        <Trans>
          This permanently deletes everything on this computer, including website sign-ins, for
          every bot that uses it. Chats stay.
        </Trans>
      }
      error={erase.error ? errorText(erase.error, t`Could not erase computer`) : null}
      busy={erase.pending}
      onConfirm={() => erase.run(activeEraseTarget)}
      confirmLabel={erase.pending ? <Trans>Erasing…</Trans> : <Trans>Erase</Trans>}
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
            {(restartTarget || restore) && eraseTarget ? <DropdownMenuSeparator /> : null}
            {eraseTarget ? (
              <DropdownMenuItem
                variant="destructive"
                onClick={(event) => {
                  event.stopPropagation();
                  openEraseConfirmation();
                }}
              >
                <Trans>Erase computer</Trans>
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
        {confirmation}
        {eraseConfirmation}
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
