import { useLingui } from "@lingui/react/macro";
import { useModelSignIn } from "@rakazo/chat-ui/model-sign-in";
import type { ModelOAuthBegin, ThinkingLevel } from "@rakazo/contracts";
import { clampCatalogThinkingLevel } from "@rakazo/core";
import * as Clipboard from "expo-clipboard";
import type { RefObject } from "react";
import { useCallback, useRef, useState } from "react";
import { Platform } from "react-native";
import type { rpc as apiRpc } from "../api/api";
import type { MobileModel, MobileModelCredential } from "../api/mobile-types";
import { errorText } from "../api/user-error";
import { waitForModelOAuth } from "../models/model-auth";
import { analyticsClient } from "../native/analytics-surface";
import { openProviderPage } from "../platform/open-url";
import type { SettingsTarget } from "../query/settings-target";

type SubscriptionSignInOptions = {
  rpc: typeof apiRpc;
  selected: MobileModel | undefined;
  thinkingLevel: ThinkingLevel | null;
  makeDefault: boolean;
  scope: SettingsTarget["scope"];
  credentialIdRef: RefObject<string | null>;
  setCredentialId: (id: string) => void;
  onSaved?: (credential: MobileModelCredential) => void;
  modelId: string;
  load: (preferred: { modelId?: string }) => Promise<unknown>;
  finishConnecting: (connectedModelId: string, connectedCredentialId: string) => Promise<boolean>;
  publishFeedback: (next: { error?: string | null; notice?: string | null }) => void;
  clearFeedback: () => void;
};

/** Signing in to a model subscription in the browser, by link or by pasted code. */
export function useSubscriptionSignIn({
  rpc,
  selected,
  thinkingLevel,
  makeDefault,
  scope,
  credentialIdRef,
  setCredentialId,
  onSaved,
  modelId,
  load,
  finishConnecting,
  publishFeedback,
  clearFeedback,
}: SubscriptionSignInOptions) {
  const { t } = useLingui();
  const openingLoginIdRef = useRef<string | null>(null);
  // The sign-in whose page is open in a sheet below Rakazo; copying its code must not reopen it.
  const [sheetLoginId, setSheetLoginId] = useState<string | null>(null);
  const sheetLoginIdRef = useRef<string | null>(null);
  const showSheet = (loginId: string | null) => {
    sheetLoginIdRef.current = loginId;
    setSheetLoginId(loginId);
  };

  const {
    start,
    isCurrent,
    reportSignInStep,
    cancelOAuthAttempt: cancelOAuth,
    ...signIn
  } = useModelSignIn({
    cancel: (loginId, reason) => rpc("models/cancelOAuth", { loginId, reason }),
    report: (loginId, step) => rpc("analytics/modelSignInStep", { loginId, step }),
    submit: (loginId, code, signal) => rpc("models/submitOAuthCode", { loginId, code }, { signal }),
    async finish(login, signal) {
      await waitForModelOAuth(login, signal, rpc);
      if (signal.aborted) return;
      return rpc("models/finishOAuth", { loginId: login.loginId }, { signal });
    },
    open: openSignInPage,
    clearError: clearFeedback,
    onExpired: () => publishFeedback({ error: t`This code expired. Start again.` }),
    onError: (err, phase) =>
      publishFeedback({
        error: errorText(
          err,
          phase === "start" ? t`Could not start sign-in` : t`Could not finish sign-in`,
        ),
      }),
    async onFinished(controller, saved) {
      credentialIdRef.current = saved.id;
      setCredentialId(saved.id);
      onSaved?.(saved);
      // A new subscription can save a stronger model than the one the form showed.
      const savedModelId = saved.modelId ?? selected?.id ?? modelId;
      if (await finishConnecting(savedModelId, saved.id)) return;
      await load({ modelId: savedModelId });
      if (controller.signal.aborted) return;
      publishFeedback({ notice: t`Subscription connected.` });
    },
  });
  const leaveSignIn = useCallback(() => cancelOAuth("left"), [cancelOAuth]);
  async function openSignInPage(login: ModelOAuthBegin) {
    const { loginId } = login;
    if (!isCurrent(loginId) || openingLoginIdRef.current === loginId) return;
    openingLoginIdRef.current = loginId;
    clearFeedback();
    let error = t`Could not copy the code. Try again.`;
    try {
      // Finish copying while Rakazo is still in the foreground, before switching apps.
      if (login.mode === "device-code") {
        const copied = await Clipboard.setStringAsync(login.userCode);
        if (!isCurrent(loginId)) return;
        if (!copied) {
          publishFeedback({ error });
          return;
        }
        reportSignInStep("code_copied", loginId);
        if (sheetLoginIdRef.current === loginId) return;
      }
      error = t`Could not open the sign-in page. Try again.`;
      // Marked open before the sheet appears; the app may not re-render underneath it.
      if (Platform.OS === "android") showSheet(loginId);
      const sheet = await openProviderPage(login.verificationUri, () => {
        reportSignInStep("sheet_closed", loginId);
        if (sheetLoginIdRef.current === loginId) showSheet(null);
      });
      if (sheet) reportSignInStep("sheet_opened", loginId);
      else if (sheetLoginIdRef.current === loginId) showSheet(null);
      reportSignInStep("page_opened", loginId);
    } catch {
      if (sheetLoginIdRef.current === loginId) showSheet(null);
      if (isCurrent(loginId)) publishFeedback({ error });
    } finally {
      if (openingLoginIdRef.current === loginId) openingLoginIdRef.current = null;
    }
  }

  async function startSubscriptionSignIn() {
    if (!selected) return;
    return start((signal) =>
      rpc(
        "models/beginOAuth",
        {
          provider: selected.provider,
          modelId: selected.id,
          thinkingLevel: clampCatalogThinkingLevel(
            thinkingLevel,
            selected.thinkingLevels,
          ) as ThinkingLevel | null,
          makeDefault,
          scope,
          label: selected.providerName ?? selected.provider,
          credentialId: credentialIdRef.current,
          codePage: true,
          ...analyticsClient(),
        },
        { signal },
      ),
    );
  }
  async function openSignInSetup(url: string) {
    clearFeedback();
    try {
      await openProviderPage(url);
    } catch {
      publishFeedback({ error: t`Could not open security settings. Try again.` });
    }
  }

  return {
    ...signIn,
    pageOpen: signIn.oauth !== null && sheetLoginId === signIn.oauth.loginId,
    cancelOAuth,
    leaveSignIn,
    openSignInPage,
    openSignInSetup,
    startSubscriptionSignIn,
  };
}
