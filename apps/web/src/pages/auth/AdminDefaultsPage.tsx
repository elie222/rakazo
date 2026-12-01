import { Trans, useLingui } from "@lingui/react/macro";
import { buttonVariants, SectionHeading } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft } from "lucide-react";
import { Link, Navigate } from "react-router-dom";
import { ComputerProviderSettings } from "../../components/computers/ComputerProviderSettings";
import { PageLoading } from "../../components/PageLoading";
import { WindowChrome } from "../../components/WindowChrome";
import { useSpaceQueries } from "../../lib/query/query";
import { DeploymentModelSettings } from "../model-settings/deployment-model-settings";

/** What everyone on this server gets until they choose their own. */
export function AdminDefaultsPage() {
  const { t } = useLingui();
  const me = useQuery(useSpaceQueries().me.queryOptions());
  if (me.isPending) return <PageLoading />;
  if (!me.data?.isAdmin) return <Navigate to="/app" replace />;
  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden bg-background text-foreground">
      <WindowChrome />
      <header className="flex items-center gap-3 border-b px-4 py-3">
        <Link
          to="/admin"
          className={buttonVariants({ variant: "ghost", size: "icon" })}
          aria-label={t`Back`}
        >
          <ChevronLeft className="rtl:rotate-180" />
        </Link>
        <h1 className="flex-1 font-medium">
          <Trans>Server defaults</Trans>
        </h1>
      </header>
      <main className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl px-4 py-6">
          <DeploymentModelSettings />
          {me.data.computerSettingsEnabled ? (
            <section data-testid="deployment-computer-settings">
              <SectionHeading>
                <Trans>Bot computers</Trans>
              </SectionHeading>
              <ComputerProviderSettings scope="deployment" />
            </section>
          ) : null}
        </div>
      </main>
    </div>
  );
}
