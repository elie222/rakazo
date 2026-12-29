import { Trans, useLingui } from "@lingui/react/macro";
import type { ComputerStatus } from "@rakazo/contracts";
import { computerRepairAction, computerRepairBlocked } from "@rakazo/contracts";
import { useState } from "react";
import { computerUpdates } from "../../lib/computers/computer-updates";
import { useSave } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { ConfirmDialog } from "../ConfirmDialog";
import { ComputerRestartButton } from "./ComputerRestartButton";

type Action = "recover" | "reset";

/**
 * The one repair a broken computer offers: rebuild its system where the computer can be updated
 * in place, and otherwise restore its last saved workspace. Shown only beside a failure.
 */
export function ComputerMaintenanceActions({
  botId,
  computer,
  onChanged,
  onRestarted,
}: {
  botId: string;
  computer: ComputerStatus | null;
  onRestarted: () => Promise<void>;
  onChanged: () => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const { t } = useLingui();
  const repair = useSave({
    save: async (action: Action, rpc) => {
      if (action === "recover")
        await computerUpdates.start(botId, "recover", (id) => rpc.computer.recover({ botId: id }));
      else await rpc.computer.reset({ botId });
      setConfirming(false);
      await onChanged();
    },
  });
  const pending = repair.pending;

  // The shared status can belong to another bot's open computer; acting on this bot needs its own.
  if (computer?.botId !== botId) return null;
  if (
    computer.state !== "error" &&
    computer.state !== "running" &&
    computer.state !== "suspended" &&
    computer.state !== "stopped"
  )
    return null;

  const restoreDisabled = computerRepairBlocked(computer) || pending;
  const action: Action = computerRepairAction(computer);

  return (
    <>
      <ComputerRestartButton
        botId={botId}
        computer={computer}
        onChanged={onRestarted}
        variant="menu"
        restore={
          action === "reset" && computer.canControl === false
            ? undefined
            : {
                disabled: restoreDisabled,
                onClick: () => {
                  repair.reset();
                  setConfirming(true);
                },
              }
        }
      />
      <ConfirmDialog
        open={confirming}
        onCancel={() => setConfirming(false)}
        title={<Trans>Restore last save?</Trans>}
        description={
          <Trans>The computer goes back to its last saved workspace. Unsaved work is lost.</Trans>
        }
        error={repair.error ? errorText(repair.error, t`Could not update computer`) : null}
        confirmDisabled={restoreDisabled}
        onConfirm={() => repair.run(action)}
        confirmLabel={pending ? <Trans>Restoring…</Trans> : <Trans>Restore</Trans>}
      />
    </>
  );
}
