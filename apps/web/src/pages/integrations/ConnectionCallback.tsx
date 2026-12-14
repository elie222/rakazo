import { Button } from "@autobots/ui-web";
import { Trans } from "@lingui/react/macro";
import { useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { PageLoading } from "../../components/PageLoading";

/**
 * Where a provider sends the browser back after the signed-in user approved a connection:
 * finishes it as that user, then opens the settings section it belongs to.
 */
export function ConnectionCallbackPage({
  complete,
  settings,
}: {
  complete: (input: { state: string; code: string }) => Promise<unknown>;
  settings: string;
}) {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [failed, setFailed] = useState(false);
  const handled = useRef(false);
  const settingsPath = `/app?settings=${settings}`;
  useEffect(() => {
    if (handled.current) return;
    handled.current = true;
    const state = params.get("state");
    const code = params.get("code");
    if (!state || !code) {
      setFailed(true);
      return;
    }
    complete({ state, code }).then(
      () => navigate(settingsPath, { replace: true }),
      () => setFailed(true),
    );
  }, [complete, navigate, params, settingsPath]);
  if (!failed) return <PageLoading />;
  return (
    <div className="grid min-h-screen place-items-center bg-background p-6 text-center">
      <div>
        <div className="text-heading3 text-foreground">
          <Trans>Could not connect</Trans>
        </div>
        <Button type="button" className="mt-5" onClick={() => navigate(settingsPath)}>
          <Trans>Return to Autobots</Trans>
        </Button>
      </div>
    </div>
  );
}
