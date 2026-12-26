import { Trans } from "@lingui/react/macro";
import { buttonVariants, SectionHeading } from "@rakazo/ui-web";
import { useEffect } from "react";

export function IntegrationCallbackPage() {
  const result = new URLSearchParams(window.location.search).get("checkout");
  const checkout = result === "success" || result === "cancel";
  useEffect(() => {
    if (checkout) return;
    // The original app verifies the connection with the backend. This window
    // only finishes the browser flow, including when OAuth has severed opener.
    window.close();
  }, [checkout]);

  if (checkout)
    return (
      <main className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-background p-6 text-center">
        <SectionHeading as="h2" variant="heading">
          {result === "success" ? (
            <Trans>Checkout complete</Trans>
          ) : (
            <Trans>Checkout canceled</Trans>
          )}
        </SectionHeading>
        <a className={buttonVariants({ size: "xl" })} href="rakazo://billing">
          <Trans>Open Rakazo</Trans>
        </a>
      </main>
    );

  return (
    <div className="grid min-h-screen place-items-center bg-background p-6 text-center text-muted-foreground">
      <p>
        <Trans>You can close this window.</Trans>
      </p>
    </div>
  );
}
