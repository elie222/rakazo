import { Trans, useLingui } from "@lingui/react/macro";
import {
  matchesOAuthCallbackIss,
  mobileMcpOAuthReturnUrl,
  readOAuthCallbackIss,
} from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { MCP_OAUTH_CHANNEL } from "../../lib/integrations/mcp-connect";
import {
  readStoredMcpOAuthSession,
  removeStoredMcpOAuthSession,
} from "../../lib/integrations/mcp-oauth-channel";
import { createSpaceRpc, rpc } from "../../lib/query/rpc";
import { errorText } from "../../lib/query/user-error";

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
  useEffect(() => {
    const appReturn = mobileMcpOAuthReturnUrl(params);
    if (appReturn) {
      window.location.replace(appReturn);
      return;
    }
    const states = params.getAll("state");
    const state = states.length === 1 && states[0] ? states[0] : null;
    if (state && handledState.current === state) return;
    const codes = params.getAll("code");
    const errors = params.getAll("error");
    const errorDescriptions = params.getAll("error_description");
    const hasCodeParam = codes.length > 0;
    const hasErrorParam = errors.length > 0;
    const hasErrorDescriptionParam = errorDescriptions.length > 0;
    const code = codes.length === 1 && codes[0]?.trim() ? codes[0] : null;
    const errorCode = errors.length === 1 && errors[0]?.trim() ? errors[0] : null;
    const paramsWellFormed =
      states.length === 1 &&
      Boolean(state?.trim()) &&
      codes.length <= 1 &&
      errors.length <= 1 &&
      errorDescriptions.length <= 1 &&
      !(hasCodeParam && (hasErrorParam || hasErrorDescriptionParam)) &&
      (!hasCodeParam || code !== null) &&
      (!hasErrorParam || errorCode !== null) &&
      (hasErrorParam || !hasErrorDescriptionParam);
    const issResult = readOAuthCallbackIss(params);
    const storedSession =
      paramsWellFormed && state ? readStoredMcpOAuthSession(POPUP_NAME, state) : null;
    const verified = Boolean(
      paramsWellFormed &&
        state &&
        issResult.ok &&
        storedSession &&
        (storedSession.legacy || matchesOAuthCallbackIss(issResult.iss, storedSession)),
    );
    const fail = (message: string, sessionId: string) => {
      setError(message);
      const channel = new BroadcastChannel(POPUP_NAME);
      channel.postMessage({ type: "mcp-oauth-failed", sessionId, message });
      channel.close();
    };
    const forget = () => {
      if (state) removeStoredMcpOAuthSession(POPUP_NAME, state);
    };
    // Require a verified local expectation (`state` + `iss`, or a pre-deploy plain Space ID
    // whose server-side session still checks `state`, PKCE, and any provided `iss`) before
    // calling `mcp.oauth.complete`, showing `error_description`, or broadcasting failure.
    if (!verified || !state || !storedSession || !issResult.ok) {
      setError(t`OAuth authorization could not be verified.`);
      return;
    }
    if (!code) {
      handledState.current = state;
      forget();
      fail(errorDescriptions[0] ?? t`OAuth authorization was cancelled.`, state);
      return;
    }
    handledState.current = state;
    // The sign-in finishes in the Space that began it, which another tab may since have left.
    const spaceId = storedSession.spaceId;
    const client = spaceId === null ? rpc : createSpaceRpc(spaceId || null);
    void client.mcp.oauth
      .complete({
        sessionId: state,
        code,
        state,
        ...(issResult.iss !== undefined ? { iss: issResult.iss } : {}),
      })
      .then(() => {
        forget();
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
        fail(errorText(err, t`Could not complete OAuth`), state);
      });
  }, [navigate, params, t]);
  const showReturn = Boolean(error) && !window.name.startsWith(`${POPUP_NAME}:`);
  return (
    <div className="grid min-h-screen place-items-center bg-background p-6 text-center">
      <div>
        <div className="text-heading3 text-foreground">
          {error ? (
            <Trans>OAuth connection failed</Trans>
          ) : done ? (
            <Trans>Connected</Trans>
          ) : (
            <Trans>Finishing MCP connection…</Trans>
          )}
        </div>
        {error ? <p className="mt-2 max-w-md text-body text-muted-foreground">{error}</p> : null}
        {showReturn ? (
          <Button type="button" className="mt-5" onClick={() => navigate("/app")}>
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
