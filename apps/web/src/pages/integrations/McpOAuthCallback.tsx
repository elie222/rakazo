import { Trans, useLingui } from "@lingui/react/macro";
import { mcpOAuthAppReturnUrl } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { MCP_OAUTH_CHANNEL } from "../../lib/integrations/mcp-connect";
import { createSpaceRpc, rpc, selectedSpaceId } from "../../lib/query/rpc";
import { errorText } from "../../lib/query/user-error";
import { searchString, withShellOverlay } from "../shell/shell-overlay-url";

// The window.open name set by the OAuth popup flow. Providers whose login
// pages send COOP sever window.opener mid-flow, but the window name survives,
// so it is the reliable "we are the popup" marker.
const POPUP_NAME = MCP_OAUTH_CHANNEL;

function accessPath(accessServerId: string, spaceId: string | null) {
  const params = withShellOverlay(new URLSearchParams(), {
    kind: "mcp",
    accessServerId,
    spaceId: spaceId || null,
  });
  return `/app${searchString(params)}`;
}

export function McpOAuthCallbackPage() {
  const { t } = useLingui();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const returnPath = useRef<() => string>(() => "/app");
  const handledState = useRef<string | null>(null);
  useEffect(() => {
    const appReturn = mcpOAuthAppReturnUrl(params);
    if (appReturn) {
      window.location.replace(appReturn);
      return;
    }
    const fail = (message: string) => {
      setError(message);
      const channel = new BroadcastChannel(POPUP_NAME);
      channel.postMessage({ type: "mcp-oauth-failed", sessionId: params.get("state"), message });
      channel.close();
    };
    const code = params.get("code");
    const state = params.get("state");
    if (!state) {
      fail(params.get("error_description") ?? t`OAuth authorization was cancelled.`);
      return;
    }
    if (handledState.current === state) return;
    handledState.current = state;
    // The sign-in finishes in the Space that began it, which another tab may since have left.
    const spaceKey = `${POPUP_NAME}:${state}`;
    let accessServerId: string | null = null;
    try {
      accessServerId = sessionStorage.getItem(`${spaceKey}:access`);
      sessionStorage.removeItem(`${spaceKey}:access`);
    } catch {
      // A browser without session storage still finishes the sign-in.
    }
    let spaceId: string | null = null;
    try {
      spaceId = localStorage.getItem(spaceKey);
      localStorage.removeItem(spaceKey);
    } catch {
      // The server can recover the originating Space from the OAuth session.
    }
    // After a denial, retry in the catalog unless another tab has switched Spaces.
    returnPath.current = () => {
      if (!accessServerId) return "/app";
      return spaceId !== null && (spaceId || null) !== selectedSpaceId()
        ? accessPath(accessServerId, spaceId)
        : "/app?integrations";
    };
    if (!code) {
      fail(params.get("error_description") ?? t`OAuth authorization was cancelled.`);
      return;
    }
    const complete = async () => {
      const origin = spaceId ?? (await rpc.mcp.oauth.sessionSpace({ sessionId: state }));
      const client = origin === null ? rpc : createSpaceRpc(origin || null);
      const result = await client.mcp.oauth.complete({ sessionId: state, code, state });
      return { result, origin };
    };
    void complete()
      .then(({ result, origin }) => {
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
        navigate(accessServerId ? accessPath(accessServerId, origin) : "/app?mcp_oauth=connected", {
          replace: true,
        });
      })
      .catch((err: unknown) => {
        fail(errorText(err, t`Could not complete OAuth`));
      });
  }, [navigate, params, t]);
  const showReturn = Boolean(error) && !window.name.startsWith(`${POPUP_NAME}:`);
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
            onClick={() => navigate(returnPath.current(), { replace: true })}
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
