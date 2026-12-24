import { t } from "@lingui/core/macro";
import { useModelSignIn } from "@rakazo/chat-ui/model-sign-in";
import type { ModelCredential, SettingsScope, ThinkingLevel } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import {
  analyticsSurface,
  desktopBridge,
  oauthStateOf,
  onDesktopOAuthCallback,
} from "../platform/desktop";
import { useSpaceRpc } from "../query/space-rpc";
import { errorText } from "../query/user-error";
import { waitForModelOAuth } from "./model-auth";

export type ModelOAuthSignInBegin = {
  provider: string;
  /** The connection to sign in again; null adds another. */
  credentialId?: string | null;
  modelId?: string;
  thinkingLevel?: ThinkingLevel | null;
  makeDefault?: boolean;
  /** Where makeDefault sets the main model. */
  scope?: SettingsScope;
  label?: string;
};

/**
 * Shared subscription sign-in lifecycle for desktop loopback capture and the
 * paste fallback. Preserves attempt-owned capture unsubscribe and submitting
 * guards so cancel-and-retry cannot drop a newer callback.
 */
export function useModelOAuthSignIn(options: {
  /** `saved` is the connection the sign-in saved, with the model it runs. */
  onFinished: (controller: AbortController, saved: ModelCredential) => void | Promise<void>;
  onError: (message: string) => void;
  onClearError?: () => void;
}) {
  const rpc = useSpaceRpc();
  const { start, isCurrent, ...signIn } = useModelSignIn({
    cancel: (loginId, reason) => rpc.models.cancelOAuth({ loginId, reason }),
    report: (loginId, step) => rpc.analytics.modelSignInStep({ loginId, step }),
    submit: (loginId, code, signal) => rpc.models.submitOAuthCode({ loginId, code }, { signal }),
    async finish(login, signal) {
      await waitForModelOAuth(login, signal, rpc);
      if (signal.aborted) return;
      return rpc.models.finishOAuth({ loginId: login.loginId }, { signal });
    },
    async open(login, submit, register) {
      // Subscribe before opening: an authorized provider can redirect immediately.
      const release = onDesktopOAuthCallback(submit, oauthStateOf(login.verificationUri));
      const browser = desktopBridge()?.oauth;
      register(() => {
        release?.();
        if (browser?.open && browser.cancel)
          void bestEffort("close sign-in page", browser.cancel(login.verificationUri));
      });
      if (!browser?.open) return;
      await browser.open(login.verificationUri);
      if (isCurrent(login.loginId)) signIn.reportSignInStep("page_opened", login.loginId);
    },
    clearError: options.onClearError,
    onFinished: options.onFinished,
    onExpired: () => options.onError(t`This code expired. Start again.`),
    onError: (err, phase) =>
      options.onError(
        errorText(
          err,
          phase === "refresh"
            ? "Connected, but could not refresh"
            : phase === "start"
              ? "Could not start sign-in"
              : "Could not finish sign-in",
        ),
      ),
  });
  function startSubscriptionSignIn(begin: ModelOAuthSignInBegin) {
    return start((signal) =>
      rpc.models.beginOAuth(
        {
          provider: begin.provider,
          ...(begin.credentialId !== undefined ? { credentialId: begin.credentialId } : {}),
          modelId: begin.modelId,
          thinkingLevel: begin.thinkingLevel,
          makeDefault: begin.makeDefault,
          ...(begin.scope ? { scope: begin.scope } : {}),
          label: begin.label,
          // A desktop that opens the browser itself receives the loopback redirect; anywhere
          // else the person opens the page from a link, so it shows a code to paste.
          codePage: !desktopBridge()?.oauth.open,
          surface: analyticsSurface(),
        },
        { signal },
      ),
    );
  }
  return { ...signIn, startSubscriptionSignIn };
}
