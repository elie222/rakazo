import { Trans } from "@lingui/react/macro";
import { ApiKeysSettings } from "../../components/settings/ApiKeysSettings";

export default function AccountApiKeysPage({ email }: { email: string }) {
  return (
    <main className="min-h-dvh bg-background p-6">
      <div className="mx-auto w-full max-w-lg space-y-4 py-8">
        <p className="break-all text-body text-muted-foreground">
          <Trans>Signed in as {email}</Trans>
        </p>
        <ApiKeysSettings />
      </div>
    </main>
  );
}
