import { Trans, useLingui } from "@lingui/react/macro";
import type { ThreadMessage } from "@rakazo/contracts";
import { ConfirmDialog } from "../../../components/ConfirmDialog";
import { useSave } from "../../../lib/query/query";
import type { RpcClient } from "../../../lib/query/rpc";
import { errorText } from "../../../lib/query/user-error";

/** Deletes the message and every later one in the open chat. */
export type ClearChatFrom = (message: ThreadMessage, rpc: RpcClient) => Promise<unknown>;

/** Asks before clearing the chat from a message; the live stream then drops what went. */
export function ClearChatFromHereDialog({
  message,
  clearChatFrom,
  onClose,
}: {
  message: ThreadMessage;
  clearChatFrom: ClearChatFrom;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const clear = useSave({
    save: (from: ThreadMessage, rpc) => clearChatFrom(from, rpc),
    onSaved: onClose,
  });
  return (
    <ConfirmDialog
      onCancel={onClose}
      title={<Trans>Clear the chat from this message?</Trans>}
      description={
        <Trans>This message and everything after it will be deleted. This can't be undone.</Trans>
      }
      error={clear.error ? errorText(clear.error, t`Could not clear the chat`) : null}
      busy={clear.pending}
      onConfirm={() => clear.run(message)}
      confirmLabel={clear.pending ? <Trans>Clearing…</Trans> : <Trans>Clear</Trans>}
    />
  );
}
