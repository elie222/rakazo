import { Trans, useLingui } from "@lingui/react/macro";
import type { ComputerStatus } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { useState } from "react";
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
}: {
  botId: string;
  computer: ComputerStatus | null;
  onChanged: () => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const { t } = useLingui();
  const restart = useSave({
    save: async (_input, rpc) => {
      await rpc.computer.restart({
        botId,
        ...(computer?.computerId ? { expectedComputerId: computer.computerId } : {}),
      });
      setConfirming(false);
      await onChanged();
    },
  });
  const pending = restart.pending;

  // The shared status can belong to another bot's open computer; acting on this bot needs its own.
  if (computer?.botId !== botId) return null;
  if (
    computer.state !== "running" &&
    computer.state !== "booting" &&
    computer.state !== "error" &&
    computer.state !== "suspended" &&
    computer.state !== "stopped"
  )
    return null;
  if (computer.controlledByOther) return null;

  return (
    <>
      <Button
        variant="outline"
        size="sm"
        disabled={pending}
        onClick={() => {
          restart.reset();
          setConfirming(true);
        }}
      >
        <Trans>Force restart computer</Trans>
      </Button>
      <ConfirmDialog
        open={confirming}
        onCancel={() => setConfirming(false)}
        title={<Trans>Force restart computer?</Trans>}
        description={
          <Trans>
            The computer is stopped and started again. Unsaved work on it is lost, and anything it
            is doing is interrupted.
          </Trans>
        }
        error={restart.error ? errorText(restart.error, t`Could not restart computer`) : null}
        confirmDisabled={pending}
        onConfirm={() => restart.run()}
        confirmLabel={pending ? <Trans>Restarting…</Trans> : <Trans>Force restart</Trans>}
      />
    </>
  );
}
