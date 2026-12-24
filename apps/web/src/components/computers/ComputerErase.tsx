import { i18n } from "@lingui/core";
import { Trans, useLingui } from "@lingui/react/macro";
import { eraseComputerWarning } from "@rakazo/i18n/computer-usage";
import { Button, toast } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useId, useState } from "react";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { ConfirmDialog } from "../ConfirmDialog";

/** Deletes everything on the bot's computer. Shown only to someone the server lets erase it. */
export function ComputerErase({ botId }: { botId: string }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const read = queries.computer.status.queryOptions({ input: { botId } });
  const { data, refetch } = useQuery(read);
  const [open, setOpen] = useState(false);
  const labelId = useId();
  const erase = useSave({
    save: (expectedComputerId: string, rpc) => rpc.computer.erase({ botId, expectedComputerId }),
    stale: [read.queryKey, queries.computer.homeVersions.queryKey({ input: { botId } })],
    onSaved: () => {
      setOpen(false);
      toast.success(t`Computer erased`);
    },
  });
  const computerId = data?.computerId;
  if (!data?.eraseBots || !computerId) return null;

  return (
    <div className="flex min-h-12 items-center justify-between gap-3 text-body text-foreground">
      <span id={labelId}>
        <Trans>Computer</Trans>
      </span>
      <Button
        variant="destructive-secondary"
        size="sm"
        aria-describedby={labelId}
        onClick={() => {
          erase.reset();
          void refetch();
          setOpen(true);
        }}
      >
        <Trash2 />
        <Trans>Erase computer</Trans>
      </Button>
      <ConfirmDialog
        open={open}
        onCancel={() => setOpen(false)}
        busy={erase.pending}
        title={<Trans>Erase computer?</Trans>}
        description={eraseComputerWarning(data.eraseBots, i18n.locale)}
        error={
          erase.error ? (
            <>
              <Trans>Could not erase computer</Trans>
              <br />
              {errorText(erase.error)}
            </>
          ) : null
        }
        confirmLabel={erase.pending ? <Trans>Erasing…</Trans> : <Trans>Erase</Trans>}
        onConfirm={() => erase.run(computerId)}
      />
    </div>
  );
}
