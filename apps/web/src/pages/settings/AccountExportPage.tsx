import { Trans } from "@lingui/react/macro";
import { SectionHeading } from "@rakazo/ui-web";
import { AccountDataSettings } from "../../components/settings/AccountDataSettings";

export default function AccountExportPage({ email }: { email: string }) {
  return (
    <main className="flex min-h-dvh items-center justify-center bg-background p-6">
      <div className="w-full max-w-md space-y-4">
        <div className="space-y-1">
          <SectionHeading as="h2" variant="heading">
            <Trans>Export account data</Trans>
          </SectionHeading>
          <p className="break-all text-body text-muted-foreground">
            <Trans>Signed in as {email}</Trans>
          </p>
        </div>
        <AccountDataSettings exportOnly />
      </div>
    </main>
  );
}
