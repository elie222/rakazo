import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { followStream } from "@rakazo/core";
import { Button, buttonVariants } from "@rakazo/ui-web";
import { cn } from "@rakazo/ui-web/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect } from "react";
import { Link, Navigate } from "react-router-dom";
import { ErrorNotice } from "../../components/ErrorNotice";
import { Notice } from "../../components/Notice";
import { PageLoading } from "../../components/PageLoading";
import { WindowChrome } from "../../components/WindowChrome";
import { useSpaceQueries } from "../../lib/query/query";
import { spaceChanged } from "../../lib/query/space-changes";
import { errorDetails } from "../../lib/query/user-error";
import { ServerUpdateSection } from "./ServerUpdateSection";

export function AdminPage() {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const me = useQuery(queries.me.queryOptions());
  const freshness = useQuery({
    ...queries.releaseFreshness.queryOptions(),
    enabled: me.data?.isAdmin === true,
  });
  if (me.isPending) return <PageLoading />;
  if (me.data && !me.data.isAdmin) return <Navigate to="/app" replace />;

  const linkClass = cn(buttonVariants({ variant: "ghost", size: "xl" }), "w-full justify-between");

  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden bg-background text-foreground">
      <WindowChrome />
      <header className="flex items-center gap-3 border-b px-4 py-3">
        <Link
          to="/app"
          className={buttonVariants({ variant: "ghost", size: "icon" })}
          aria-label={t`Back`}
        >
          <ChevronLeft className="rtl:rotate-180" />
        </Link>
        <h1 className="font-medium">
          <Trans>Admin</Trans>
        </h1>
      </header>
      <main className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl px-4 py-6">
          {me.isLoadingError ? (
            <ErrorNotice error={errorDetails(me.error, t`Could not check admin access`)}>
              <Button
                variant="outline"
                size="sm"
                disabled={me.isFetching}
                onClick={() => void me.refetch()}
              >
                <Trans>Retry</Trans>
              </Button>
            </ErrorNotice>
          ) : (
            <>
              <NoDefaultModelNotice />
              {freshness.data ? <ReleaseFreshnessNotice {...freshness.data} /> : null}
              <ServerUpdateSection enabled={me.data?.isAdmin === true} />
              <nav className="space-y-1">
                <Link to="/admin/access" className={linkClass}>
                  <Trans>Free access</Trans>
                  <ChevronRight
                    aria-hidden="true"
                    className="text-muted-foreground rtl:rotate-180"
                  />
                </Link>
                <Link to="/admin/plugins" className={linkClass}>
                  <Trans>Plugin submissions</Trans>
                  <ChevronRight
                    aria-hidden="true"
                    className="text-muted-foreground rtl:rotate-180"
                  />
                </Link>
                <Link to="/admin/templates" className={linkClass}>
                  <Trans>Shared bots</Trans>
                  <ChevronRight
                    aria-hidden="true"
                    className="text-muted-foreground rtl:rotate-180"
                  />
                </Link>
                <Link to="/admin/defaults" className={linkClass}>
                  <Trans>Server defaults</Trans>
                  <ChevronRight
                    aria-hidden="true"
                    className="text-muted-foreground rtl:rotate-180"
                  />
                </Link>
              </nav>
            </>
          )}
        </div>
      </main>
    </div>
  );
}

/** Shown while the server has no model of its own and an admin can set one. */
function NoDefaultModelNotice() {
  const queries = useSpaceQueries();
  const settings = useQuery({
    ...queries.models.deployment.get.queryOptions(),
    refetchOnWindowFocus: "always",
  });
  // Counts a model from the environment too, which the settings above leave out.
  const main = useQuery({
    ...queries.models.role.queryOptions({ input: { role: "main" } }),
    refetchOnWindowFocus: "always",
  });
  // This page opens outside the shell, whose stream reads these again for the rest of the app.
  useEffect(
    () =>
      followStream(
        (signal) => queries.notifications.subscribe.call(undefined, { signal }),
        (frame) => {
          if (frame.type === "deploymentModel") void spaceChanged("deploymentModel");
        },
      ),
    [queries],
  );
  if (!settings.data?.providers.length || main.data?.deploymentPrimary !== null) return null;
  return (
    <Notice tone="warning" className="mb-4">
      <Trans>This server has no default model, so people need their own to chat.</Trans>{" "}
      <Link className="underline underline-offset-2" to="/admin/defaults">
        <Trans>Server defaults</Trans>
      </Link>
    </Notice>
  );
}

function ReleaseFreshnessNotice({
  latestRelease,
  daysBehind,
}: {
  latestRelease: string;
  daysBehind: number;
}) {
  return (
    <Notice tone="warning" className="mb-4">
      <Plural
        value={daysBehind}
        one={`This server is # day behind ${latestRelease}.`}
        other={`This server is # days behind ${latestRelease}.`}
      />{" "}
      <a
        className="underline underline-offset-2"
        href="https://rakazo.com/docs/self-host-upgrading/"
        target="_blank"
        rel="noreferrer"
      >
        <Trans>How to upgrade</Trans>
      </a>
    </Notice>
  );
}
