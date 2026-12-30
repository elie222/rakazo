import { Trans, useLingui } from "@lingui/react/macro";
import type { BotTemplateShareStatus, ReviewBotTemplateShare } from "@rakazo/contracts";
import { followStream } from "@rakazo/core";
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Disclosure,
  SectionHeading,
  Spinner,
  Tabs,
  TabsList,
  TabsTrigger,
  Textarea,
  toast,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import type { FormEvent } from "react";
import { useEffect, useState } from "react";
import { TemplateContents } from "../../components/bot-templates/bot-templates-dialog";
import { ErrorNotice } from "../../components/ErrorNotice";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { spaceChanged } from "../../lib/query/space-changes";
import { errorDetails, errorText } from "../../lib/query/user-error";

/** Bots people on this server shared as templates, to approve or turn down. */
export function SharedBotsPanel() {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [status, setStatus] = useState<BotTemplateShareStatus>("pending");
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const shares = useQuery(queries.bots.templateShares.queryOptions({ input: { status } }));
  // This page opens outside the shell, whose stream reads these again for the rest of the app.
  const subscribe = queries.notifications.subscribe.call;
  useEffect(
    () =>
      followStream(
        (signal) => subscribe(undefined, { signal }),
        (frame) => {
          if (frame.type === "botTemplates") void spaceChanged("botTemplates");
        },
      ),
    [subscribe],
  );
  const review = useSave({
    save: (input: ReviewBotTemplateShare, rpc) => rpc.bots.reviewTemplateShare(input),
    stale: [queries.bots.templateShares.key(), queries.bots.templates.key()],
    onSaved: (_reviewed, input) => {
      if (input.decision === "reject") setRejectingId(null);
    },
    onFailed: (error, input) =>
      toast.error(
        errorText(
          error,
          input.decision === "reject"
            ? t`Could not reject this bot`
            : t`Could not approve this bot`,
        ),
      ),
  });

  const list = shares.data ?? [];
  const rejecting = list.find((share) => share.id === rejectingId && share.status === status);
  useEffect(() => {
    if (!rejecting && !review.pending) setRejectingId(null);
  }, [rejecting, review.pending]);

  function reject(event: FormEvent) {
    event.preventDefault();
    if (!rejecting || !reason.trim()) return;
    review.run({ id: rejecting.id, decision: "reject", reason: reason.trim() });
  }

  return (
    <div data-testid="bot-template-shares" className="space-y-6">
      <Tabs value={status} onValueChange={(value) => setStatus(value as BotTemplateShareStatus)}>
        <TabsList>
          <TabsTrigger value="pending" className="px-3">
            <Trans>Pending</Trans>
          </TabsTrigger>
          <TabsTrigger value="approved" className="px-3">
            <Trans>Approved</Trans>
          </TabsTrigger>
          <TabsTrigger value="rejected" className="px-3">
            <Trans>Rejected</Trans>
          </TabsTrigger>
        </TabsList>
      </Tabs>

      {shares.isPending ? (
        <div className="grid place-items-center py-10">
          <Spinner className="size-5 text-muted-foreground" aria-label={t`Loading…`} />
        </div>
      ) : shares.isError && list.length === 0 ? (
        <ErrorNotice error={errorDetails(shares.error, t`Couldn't load shared bots`)}>
          <Button variant="outline" size="sm" onClick={() => void shares.refetch()}>
            <Trans>Retry</Trans>
          </Button>
        </ErrorNotice>
      ) : list.length === 0 ? (
        <p className="text-body text-muted-foreground">
          <Trans>No shared bots</Trans>
        </p>
      ) : (
        <ul className="divide-y divide-border rounded-xl border border-border">
          {list.map((share) => (
            <li
              key={share.id}
              data-testid="bot-template-share"
              aria-label={share.template.name}
              className="space-y-3 px-4 py-4"
            >
              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1">
                  <SectionHeading className="break-words" dir="auto">
                    {share.template.name}
                  </SectionHeading>
                  <p className="break-words text-body-sm text-muted-foreground" dir="auto">
                    {share.template.summary}
                  </p>
                </div>
                {share.status !== "rejected" ? (
                  <div className="flex shrink-0 gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={review.pending}
                      onClick={() => {
                        setReason("");
                        setRejectingId(share.id);
                      }}
                    >
                      <Trans>Reject</Trans>
                    </Button>
                    {share.status === "pending" ? (
                      <Button
                        size="sm"
                        disabled={review.pending}
                        onClick={() => review.run({ id: share.id, decision: "approve" })}
                      >
                        {review.pending &&
                        review.input?.decision === "approve" &&
                        review.input.id === share.id ? (
                          <Trans>Approving…</Trans>
                        ) : (
                          <Trans>Approve</Trans>
                        )}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
              <Disclosure
                summary={<Trans>What it adds</Trans>}
                summaryClassName="text-body-sm text-muted-foreground"
              >
                <div className="mt-3">
                  <TemplateContents
                    name={share.template.name}
                    template={share.template}
                    plainText
                  />
                </div>
              </Disclosure>
              {share.reason ? (
                <p className="text-body-sm text-muted-foreground" dir="auto">
                  <Trans>Not approved: {share.reason}</Trans>
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      <Dialog
        open={Boolean(rejecting)}
        onOpenChange={(open) => {
          if (!open && !review.pending) setRejectingId(null);
        }}
      >
        <DialogContent>
          <form onSubmit={reject} className="space-y-4">
            <DialogHeader>
              <DialogTitle>
                <Trans>Reject {rejecting?.template.name}</Trans>
              </DialogTitle>
            </DialogHeader>
            <Textarea
              aria-label={t`Reason`}
              placeholder={t`Reason`}
              value={reason}
              readOnly={review.pending}
              maxLength={1000}
              required
              autoFocus
              onChange={(event) => setReason(event.target.value)}
            />
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                disabled={review.pending}
                onClick={() => setRejectingId(null)}
              >
                <Trans>Cancel</Trans>
              </Button>
              <Button
                type="submit"
                variant="destructive"
                disabled={review.pending || !reason.trim()}
              >
                {review.pending ? <Trans>Rejecting…</Trans> : <Trans>Reject</Trans>}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
