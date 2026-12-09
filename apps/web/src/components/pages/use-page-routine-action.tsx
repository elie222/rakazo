import { useLingui } from "@lingui/react/macro";
import { usePageRoutineConfirmation } from "@rakazo/chat-ui/hooks";
import { toast } from "@rakazo/ui-web";
import { useEffect, useRef } from "react";
import type { RpcClient } from "../../lib/query/rpc";
import { errorText } from "../../lib/query/user-error";
import { ConfirmDialog } from "../ConfirmDialog";

export function usePageRoutineAction(
  rpc: RpcClient,
  pageId: string | null,
  version: number | undefined,
) {
  const { t } = useLingui();
  const scope = useRef<{ pageId: string | null; version?: number; signal: AbortSignal }>(null);
  useEffect(() => {
    const controller = new AbortController();
    scope.current = { pageId, version, signal: controller.signal };
    return () => controller.abort();
  }, [pageId, version]);

  const { prepare, offer } = usePageRoutineConfirmation({
    preview: (input, signal) => rpc.pages.routineAction(input, { signal }),
    run: (input, signal) => rpc.routines.runFromPage(input, { signal }),
    onStarted: () => toast.success(t`Routine started`),
    onError: (error, phase) =>
      toast.error(
        errorText(
          error,
          phase === "preview" ? t`Could not open this routine` : t`Could not run routine`,
        ),
      ),
  });
  return {
    prepare(routineId: string) {
      const active = scope.current;
      if (pageId && version && active?.pageId === pageId && active.version === version)
        return prepare({ pageId, version, routineId }, active.signal);
    },
    dialog: offer ? (
      <ConfirmDialog
        title={offer.retry ? t`Couldn’t confirm the routine started` : t`Run this routine?`}
        description={offer.name}
        confirmLabel={offer.retry ? t`Try again` : t`Run now`}
        variant="default"
        onCancel={offer.cancel}
        onConfirm={offer.run}
      />
    ) : null,
  };
}
