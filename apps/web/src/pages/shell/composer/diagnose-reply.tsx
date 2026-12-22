import { Trans } from "@lingui/react/macro";
import { FEEDBACK_ISSUE_URL } from "@rakazo/contracts";
import {
  Button,
  buttonVariants,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  useCopyText,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useSpaceQueries } from "../../../lib/query/query";

export function DiagnoseReply({
  target,
  onClose,
}: {
  target: {
    botId?: string;
    groupId?: string;
    sideThreadId?: string;
    expectedThreadId?: string;
    messageId?: string;
  };
  onClose: () => void;
}) {
  const queries = useSpaceQueries();
  const [copied, copy, failed] = useCopyText();
  const { data, isPending, isError } = useQuery({
    ...queries.threads.diagnose.queryOptions({ input: target }),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[calc(100%-2rem)] overflow-y-auto pointer-fine:max-h-[calc(100%-5rem)]">
        <DialogHeader>
          <DialogTitle>
            <Trans>Reply diagnostics</Trans>
          </DialogTitle>
        </DialogHeader>
        {isPending ? (
          <Trans>Loading…</Trans>
        ) : isError ? (
          <Trans>Could not load diagnostics</Trans>
        ) : !data ? (
          <Trans>No reply to diagnose</Trans>
        ) : (
          <>
            <pre className="wrap-anywhere whitespace-pre-wrap text-body-sm">{data}</pre>
            <DialogFooter>
              <a
                className={buttonVariants({ variant: "secondary" })}
                href={FEEDBACK_ISSUE_URL}
                target="_blank"
                rel="noreferrer"
              >
                <Trans>Open a GitHub issue</Trans>
              </a>
              <Button onClick={() => copy(data)}>
                {copied ? (
                  <Trans>Copied</Trans>
                ) : failed ? (
                  <Trans>Copy failed</Trans>
                ) : (
                  <Trans>Copy report</Trans>
                )}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
