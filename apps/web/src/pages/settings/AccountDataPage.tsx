import { SectionHeading } from "@autobots/ui-web";
import { Trans } from "@lingui/react/macro";
import { AccountDataSettings } from "../../components/settings/AccountDataSettings";

export default function AccountDataPage({
  email,
  mode,
}: {
  email: string;
  mode: "export" | "import";
}) {
  return (
    <main className="flex min-h-dvh items-center justify-center bg-background p-6">
      <div className="w-full max-w-md space-y-4">
        <div className="space-y-1">
          <SectionHeading as="h2" variant="heading">
            {mode === "export" ? (
              <Trans>Export account data</Trans>
            ) : (
              <Trans>Import account data</Trans>
            )}
          </SectionHeading>
          <p className="break-all text-body text-muted-foreground">
            <Trans>Signed in as {email}</Trans>
          </p>
        </div>
        <AccountDataSettings key={mode} standalone={mode} />
      </div>
    </main>
  );
}
