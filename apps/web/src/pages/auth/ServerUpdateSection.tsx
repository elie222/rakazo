import { Trans, useLingui } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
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

const RELEASE_TAG = /^v\d+\.\d+\.\d+$/;
const COMMIT = /^[0-9a-f]{7,40}$/i;

/** The release when the updater pins one, else the commit the server was built from. */
function serverVersion(status: ServerUpdateStatus | undefined): string | null {
  if (status?.currentTag && RELEASE_TAG.test(status.currentTag)) return status.currentTag;
  return status?.revision && COMMIT.test(status.revision) ? status.revision.slice(0, 7) : null;
}

export function ServerUpdateSection({ enabled }: { enabled: boolean }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const status = useQuery({
    ...queries.updater.status.queryOptions(),
    enabled,
    retry: false,
    // An admin who fixes the host elsewhere comes back to see whether it worked.
    refetchOnWindowFocus: "always",
  });

  const [waiting, setWaiting] = useState(false);
  const [updateBaseline, setUpdateBaseline] = useState<{
    priorFinishedAt: string | null;
    revision: string | null;
  } | null>(null);
  const [pollTick, setPollTick] = useState<object>(() => ({}));

  const available = status.data?.available === true;
  const running = status.data?.running === true;
  const inProgress = waiting || running;

  const plan = queries.updater.check.queryOptions();
  const check = useQuery({
    ...plan,
    queryKey: [
      ...plan.queryKey,
      status.data?.currentTag,
      status.data?.revision,
      status.data?.lastRun?.finishedAt,
    ],
    enabled: enabled && available && !inProgress,
    retry: false,
  });

  const apply = useMutation({
    ...queries.updater.apply.mutationOptions(),
    onSuccess: () => {
      setUpdateBaseline({
        priorFinishedAt: status.data?.lastRun?.finishedAt ?? null,
        revision: status.data?.revision ?? null,
      });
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
    }
  }, [waiting, updateBaseline, status.data]);

  useTimeout(
    () => {
      void status.refetch().finally(() => {
        setPollTick({});
      });
    },
    inProgress ? POLL_INTERVAL_MS : null,
    pollTick,
  );

  // Only the updater's own refusal is shown: a network failure, including the API restarting
  // during an update, keeps the section as it was.
  const statusError =
    !inProgress && status.error instanceof ORPCError && status.error.code === "BAD_REQUEST"
      ? status.error
      : null;
  const version = serverVersion(status.data);
  const versionLabel = version ? <Trans>Server version: {version}</Trans> : null;
  if (!available && !waiting && !statusError) {
    return versionLabel ? (
      <p className="mb-4 px-4 text-body text-muted-foreground">{versionLabel}</p>
    ) : null;
  }

  const updateAvailable = Boolean(
    !check.isError && !check.isFetching && check.data && !check.data.upToDate,
  );
  const lastRun = status.data?.lastRun ?? null;
  const completedNow =
    !inProgress &&
    updateBaseline !== null &&
    lastRun?.finishedAt != null &&
    lastRun.finishedAt !== updateBaseline.priorFinishedAt;
  // A later scheduled check can replace lastRun before the first read from the new API.
  const revisionChanged =
    updateBaseline?.revision &&
    status.data?.revision &&
    status.data.revision !== updateBaseline.revision;
  const failedRun = !inProgress && lastRun && !lastRun.ok ? lastRun : null;

  return (
    <section
      data-testid="server-update-section"
      className="mb-4 rounded-xl border border-border px-4 py-4"
    >
      <SectionHeading variant="heading">
        <Trans>Server update</Trans>
      </SectionHeading>
      {statusError ? (
        <ErrorNotice
          error={errorDetails(statusError, t`Could not read the server update status`)}
          className="mt-3"
        />
      ) : (
        <>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-baseline gap-3 text-body text-muted-foreground">
              {versionLabel ? <span>{versionLabel}</span> : null}
              <span role="status">
                {inProgress ? (
                  <Trans>Updating server…</Trans>
                ) : check.isFetching ? (
                  <Trans>Checking…</Trans>
                ) : updateAvailable ? (
                  <Trans>Update available</Trans>
                ) : !check.isError && check.data?.upToDate ? (
                  <Trans>Up to date</Trans>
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
          {completedNow && (lastRun?.ok || revisionChanged) ? (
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
        </>
      )}
    </section>
  );
}
