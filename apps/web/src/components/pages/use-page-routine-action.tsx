import { useLingui } from "@lingui/react/macro";
import type { PageRoutineAction } from "@rakazo/contracts";
import { newClientId } from "@rakazo/core";
import { toast } from "@rakazo/ui-web";
import { useEffect, useRef, useState } from "react";
import type { RpcClient } from "../../lib/query/rpc";
import { errorText } from "../../lib/query/user-error";
import { ConfirmDialog } from "../ConfirmDialog";

export function usePageRoutineAction(
  rpc: RpcClient,
  pageId: string | null,
  version: number | undefined,
) {
  const { t } = useLingui();
  const scope = useRef<AbortController | null>(null);
  const [offer, setOffer] = useState<
    (PageRoutineAction & { name: string; updatedAt: string; clientNonce: string }) | null
  >(null);
  const pending = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    scope.current = controller;
    pending.current = false;
    setOffer(null);
    return () => controller.abort();
  }, [pageId, version]);

  async function prepare(routineId: string) {
    const signal = scope.current?.signal;
    if (!pageId || !version || !signal || signal.aborted || pending.current) return;
    pending.current = true;
    const action = { pageId, version, routineId };
    try {
      const preview = await rpc.pages.routineAction(action, { signal });
      if (!signal.aborted) setOffer({ ...action, ...preview, clientNonce: newClientId() });
    } catch (error) {
      if (!signal.aborted) {
        pending.current = false;
        toast.error(errorText(error, t`Could not open this routine`));
      }
    }
  }

  const shown = offer?.pageId === pageId && offer.version === version ? offer : null;
  function dismiss() {
    setOffer(null);
    pending.current = false;
  }
  function run() {
    const signal = scope.current?.signal;
    if (!shown || !signal || signal.aborted || !pending.current) return;
    setOffer(null);
    const { routineId, pageId, version, updatedAt, clientNonce } = shown;
    void rpc.routines
      .runFromPage({ routineId, clientNonce, pageId, version, updatedAt }, { signal })
      .then(() => {
        if (!signal.aborted) toast.success(t`Routine started`);
      })
      .catch((error: unknown) => {
        if (!signal.aborted) toast.error(errorText(error, t`Could not run routine`));
      })
      .finally(() => {
        if (!signal.aborted) pending.current = false;
      });
  }

  return {
    prepare,
    dialog: shown ? (
      <ConfirmDialog
        title={t`Run this routine?`}
        description={shown.name}
        confirmLabel={t`Run now`}
        variant="default"
        onCancel={dismiss}
        onConfirm={run}
      />
    ) : null,
  };
}
