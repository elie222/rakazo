import { Trans, useLingui } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { ServerUpdateStatus } from "@rakazo/contracts";
import { Button, SectionHeading } from "@rakazo/ui-web";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ErrorNotice } from "../../components/ErrorNotice";
import { Notice } from "../../components/Notice";
import { useSpaceQueries } from "../../lib/query/query";
import { errorDetails } from "../../lib/query/user-error";

const POLL_INTERVAL_MS = 3_000;

function formatBuildLabel(tag: string | null, revision: string | null): string | null {
  if (tag?.startsWith("sha-") && tag.length >= 11) return tag.slice(4, 11);
  if (tag && tag !== "local") return tag;
  if (revision && revision.length >= 7) return revision.slice(0, 7);
  return tag ?? revision;
}

export function ServerUpdateSection({ enabled }: { enabled: boolean }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const status = useQuery({
    ...queries.updater.status.queryOptions(),
    enabled,
    retry: false,
  });

  const [waiting, setWaiting] = useState(false);
  const [updateBaseline, setUpdateBaseline] = useState<{ priorFinishedAt: string | null } | null>(
    null,
  );
  const [pollTick, setPollTick] = useState<object>(() => ({}));

  const available = status.data?.available === true;
  const running = status.data?.running === true;
  const inProgress = waiting || running;

  const check = useQuery({
    ...queries.updater.check.queryOptions(),
    enabled: enabled && available && !inProgress,
    retry: false,
  });

  const apply = useMutation({
    ...queries.updater.apply.mutationOptions(),
    onSuccess: () => {
      setUpdateBaseline({ priorFinishedAt: status.data?.lastRun?.finishedAt ?? null });
      setWaiting(true);
      setPollTick({});
    },
  });

  // While the updater recreates the API container, status reads may briefly fail until it returns.
  useEffect(() => {
    if (!waiting || !updateBaseline) return;
    const data: ServerUpdateStatus | undefined = status.data;
    if (!data?.available) return;
    if (data.running) return;
    const finishedAt = data.lastRun?.finishedAt ?? null;
    if (finishedAt && finishedAt !== updateBaseline.priorFinishedAt) {
      setWaiting(false);
      void check.refetch();
    }
  }, [waiting, updateBaseline, status.data, check.refetch]);

  useTimeout(
    () => {
      void status.refetch().finally(() => {
        setPollTick({});
      });
    },
    inProgress ? POLL_INTERVAL_MS : null,
    pollTick,
  );

  if (!available && !waiting) return null;

  const currentLabel = formatBuildLabel(
    status.data?.currentTag ?? null,
    status.data?.revision ?? null,
  );
  const targetLabel = formatBuildLabel(
    check.data?.targetTag ?? null,
    check.data?.targetCommit ?? null,
  );
  const updateAvailable = Boolean(check.data && !check.data.upToDate);
  const lastRun = status.data?.lastRun ?? null;
  const completedNow =
    !inProgress &&
    updateBaseline !== null &&
    lastRun?.finishedAt !== null &&
    lastRun?.finishedAt !== updateBaseline.priorFinishedAt;
  const failedRun = !inProgress && lastRun && !lastRun.ok ? lastRun : null;

  return (
    <section
      data-testid="server-update-section"
      className="mb-4 rounded-xl border border-border px-4 py-4"
    >
      <SectionHeading variant="heading">
        <Trans>Server update</Trans>
      </SectionHeading>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-baseline gap-3 text-body text-muted-foreground">
          {currentLabel ? <span className="font-mono text-body-sm">{currentLabel}</span> : null}
          <span role="status">
            {inProgress ? (
              <Trans>Updating server…</Trans>
            ) : updateAvailable ? (
              targetLabel ? (
                <Trans>Update available ({targetLabel})</Trans>
              ) : (
                <Trans>Update available</Trans>
              )
            ) : check.data?.upToDate ? (
              <Trans>Up to date</Trans>
            ) : check.isFetching ? (
              <Trans>Checking…</Trans>
            ) : null}
          </span>
        </div>
        {inProgress ? (
          <Button variant="default" disabled>
            <Trans>Updating…</Trans>
          </Button>
        ) : updateAvailable ? (
          <Button
            variant="default"
            disabled={apply.isPending}
            onClick={() => apply.mutate(undefined)}
          >
            <Trans>Update server</Trans>
          </Button>
        ) : (
          <Button
            variant="outline"
            disabled={check.isFetching}
            onClick={() => void check.refetch()}
          >
            <Trans>Check for updates</Trans>
          </Button>
        )}
      </div>
      {completedNow && lastRun?.ok ? (
        <Notice tone="success" className="mt-3 items-center justify-between">
          <span>
            <Trans>Server updated. Reload to use the new version.</Trans>
          </span>{" "}
          <Button
            variant="outline"
            size="sm"
            className="ml-2"
            onClick={() => window.location.reload()}
          >
            <Trans>Reload</Trans>
          </Button>
        </Notice>
      ) : null}
      {apply.isError ? (
        <ErrorNotice
          error={errorDetails(apply.error, t`Could not start the server update`)}
          className="mt-3"
        />
      ) : null}
      {check.isError && !inProgress ? (
        <ErrorNotice
          error={errorDetails(check.error, t`Could not check for updates`)}
          className="mt-3"
        />
      ) : null}
      {failedRun ? (
        <ErrorNotice
          error={{
            message: failedRun.restartAdvice || failedRun.error || t`Server update failed`,
            helpUrl: undefined,
          }}
          className="mt-3"
        />
      ) : null}
    </section>
  );
}
