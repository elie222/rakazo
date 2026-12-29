import { Trans, useLingui } from "@lingui/react/macro";
import { mcpOAuthAppReturnUrl } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { MCP_OAUTH_CHANNEL } from "../../lib/integrations/mcp-connect";
import { createSpaceRpc, rpc } from "../../lib/query/rpc";
import { errorCode, errorText } from "../../lib/query/user-error";

// The window.open name set by the OAuth popup flow. Providers whose login
// pages send COOP sever window.opener mid-flow, but the window name survives,
// so it is the reliable "we are the popup" marker.
const POPUP_NAME = MCP_OAUTH_CHANNEL;

export function McpOAuthCallbackPage() {
  const { t } = useLingui();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const handledState = useRef<string | null>(null);
  const appReturn = mcpOAuthAppReturnUrl(params);
  useEffect(() => {
    if (appReturn) {
      window.location.replace(appReturn);
      return;
    }
    const fail = (message: string, code?: unknown) => {
      setError(message);
      const channel = new BroadcastChannel(POPUP_NAME);
      channel.postMessage({
        type: "mcp-oauth-failed",
        sessionId: params.get("state"),
        message,
        code,
        providerError: params.get("error"),
      });
      channel.close();
    };
    const code = params.get("code");
    const state = params.get("state");
    if (!code || !state) {
      fail(params.get("error_description") ?? t`OAuth authorization was cancelled.`);
      return;
    }
    if (handledState.current === state) return;
    handledState.current = state;
    // The sign-in finishes in the Space that began it, which another tab may since have left.
    const spaceKey = `${POPUP_NAME}:${state}`;
    let spaceId: string | null = null;
    try {
      spaceId = localStorage.getItem(spaceKey);
    } catch {
      // The server can recover the originating Space from the OAuth session.
    }
    const complete = async () => {
      const origin = spaceId ?? (await rpc.mcp.oauth.sessionSpace({ sessionId: state }));
      const client = origin === null ? rpc : createSpaceRpc(origin || null);
      return client.mcp.oauth.complete({ sessionId: state, code, state });
    };
    const forget = () => {
      try {
        localStorage.removeItem(spaceKey);
      } catch {
        // A key left behind only names a finished sign-in's Space.
      }
    };
    void complete()
      .then((result) => {
        forget();
        if (result.cardError) {
          setDone(true);
          fail(result.cardError);
          return;
        }
        const channel = new BroadcastChannel(POPUP_NAME);
        channel.postMessage({ type: "mcp-oauth-complete", sessionId: state });
        channel.close();
        if (window.name.startsWith(`${POPUP_NAME}:`)) {
          setDone(true);
          window.close();
          return;
        }
        navigate("/app?mcp_oauth=connected", { replace: true });
      })
      .catch((err: unknown) => {
        forget();
        fail(errorText(err, t`Could not complete OAuth`), errorCode(err));
      });
  }, [appReturn, navigate, params, t]);
  const showReturn =
    Boolean(appReturn) || (Boolean(error) && !window.name.startsWith(`${POPUP_NAME}:`));
  return (
    <div className="grid min-h-screen place-items-center bg-background p-6 text-center">
      <div>
        <div className="text-heading3 text-foreground">
          {done ? (
            <Trans>Connected</Trans>
          ) : error ? (
            <Trans>OAuth connection failed</Trans>
          ) : (
            <Trans>Finishing MCP connection…</Trans>
          )}
        </div>
        {error ? <p className="mt-2 max-w-md text-body text-muted-foreground">{error}</p> : null}
        {showReturn ? (
          <Button
            type="button"
            className="mt-5"
            onClick={() => (appReturn ? window.location.assign(appReturn) : navigate("/app"))}
          >
            <Trans>Return to Rakazo</Trans>
          </Button>
        ) : (
          <p className="mt-2 text-body text-muted-foreground">
            {error || done ? (
              <Trans>You can close this window.</Trans>
            ) : (
              <Trans>You can close this tab if it does not redirect automatically.</Trans>
            )}
          </p>
        )}
      </div>
    </div>
  );
}
