import { Trans, useLingui } from "@lingui/react/macro";
import type {
  BotTemplateContent,
  BotTemplateShare,
  BotTemplateShareStatus,
  ReviewBotTemplateShare,
} from "@rakazo/contracts";
import { botTemplateInstructionsText, botTemplateSkillText, formatCron } from "@rakazo/core";
import { cronLabels } from "@rakazo/i18n/cron";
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
import { useInfiniteQuery } from "@tanstack/react-query";
import type { FormEvent } from "react";
import { useEffect, useState } from "react";
import { ErrorNotice } from "../../components/ErrorNotice";
import { followStream } from "../../lib/query/follow-stream";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { spaceChanged } from "../../lib/query/space-changes";
import { errorDetails, errorText } from "../../lib/query/user-error";

/** Verbatim plain text for admin review so raw HTML, links, and images cannot hide or phone out. */
function SharedTemplateContents({ template }: { template: BotTemplateContent }) {
  const { t, i18n } = useLingui();
  const schedule = (crons: string[]) =>
    crons.map((cron) => formatCron(cron, cronLabels(i18n.locale))).join(", ");
  const items = [
    {
      key: "bot",
      title: template.name,
      detail: t`Instructions`,
      body: botTemplateInstructionsText(template),
    },
    ...template.skills.map((skill) => ({
      key: `skill:${skill.name}`,
      title: skill.name,
      detail: t`Skill`,
      body: botTemplateSkillText(skill),
    })),
    ...template.routines.map((routine, index) => ({
      key: `routine:${index}`,
      title: routine.name,
      detail: t`${schedule(routine.crons)}, paused until you turn it on`,
      body: routine.prompt,
    })),
  ];

  return (
    <section className="space-y-2">
      <SectionHeading className="px-1">
        <Trans>Adds</Trans>
      </SectionHeading>
      <ul className="divide-y divide-border/60 rounded-xl border border-border/70">
        {items.map((item) => (
          <li key={item.key} className="space-y-2 px-4 py-3">
            <div>
              <div className="break-words text-body-lg font-medium" dir="auto">
                {item.title}
              </div>
              <div className="text-body-sm text-muted-foreground">{item.detail}</div>
            </div>
            <p
              className="rounded-lg bg-background px-3.5 py-2.5 whitespace-pre-wrap break-words text-body-sm"
              dir="auto"
            >
              {item.body}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Bots people on this server shared as templates, to approve or turn down. */
export function SharedBotsPanel() {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [status, setStatus] = useState<BotTemplateShareStatus>("pending");
  const [rejecting, setRejecting] = useState<BotTemplateShare | null>(null);
  const [reason, setReason] = useState("");
  const shares = useInfiniteQuery(
    queries.bots.templateShares.infiniteOptions({
      input: (cursor: string | undefined) => ({ status, cursor }),
      initialPageParam: undefined,
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
  );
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
      if (input.decision === "reject") setRejecting(null);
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

  function reject(event: FormEvent) {
    event.preventDefault();
    if (!rejecting || !reason.trim()) return;
    review.run({ id: rejecting.id, decision: "reject", reason: reason.trim() });
  }

  const list = shares.data?.pages.flatMap((page) => page.items) ?? [];
  const loadError = shares.isError ? (
    <ErrorNotice error={errorDetails(shares.error, t`Couldn't load shared bots`)}>
      <Button
        variant="outline"
        size="sm"
        onClick={() =>
          void (shares.isFetchNextPageError ? shares.fetchNextPage() : shares.refetch())
        }
      >
        <Trans>Retry</Trans>
      </Button>
    </ErrorNotice>
  ) : null;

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
        loadError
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
                        setRejecting(share);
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
                        {review.pending && review.input?.id === share.id ? (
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
                <div className="mt-3 space-y-4">
                  <div className="rounded-xl border border-border/60 bg-background px-4 py-3 text-body">
                    <p className="whitespace-pre-wrap break-words" dir="auto">
                      {share.template.sample}
                    </p>
                  </div>
                  <SharedTemplateContents template={share.template} />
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
      {shares.isError && list.length > 0 ? (
        // A later read failed (Load more, or reading the list again): the requests above stay.
        loadError
      ) : shares.hasNextPage ? (
        <div className="flex justify-center">
          <Button
            variant="outline"
            size="sm"
            disabled={shares.isFetchingNextPage}
            onClick={() => void shares.fetchNextPage()}
          >
            {shares.isFetchingNextPage ? <Trans>Loading…</Trans> : <Trans>Load more</Trans>}
          </Button>
        </div>
      ) : null}

      <Dialog
        open={rejecting !== null}
        onOpenChange={(open) => {
          if (!open && !review.pending) setRejecting(null);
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
                onClick={() => setRejecting(null)}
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
