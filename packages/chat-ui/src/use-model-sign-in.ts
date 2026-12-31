import type {
  AnalyticsModelSignInStep,
  ModelCredential,
  ModelOAuthBegin,
  ModelSignInCancelReason,
} from "@rakazo/contracts";
import { cancelModelOAuthAttempt, finishModelOAuthAttempt } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTimeout } from "./hooks.js";

type SignIn = {
  cancel: (loginId: string, reason: ModelSignInCancelReason) => Promise<unknown>;
  report: (loginId: string, step: AnalyticsModelSignInStep) => Promise<unknown>;
  submit: (loginId: string, code: string, signal: AbortSignal) => Promise<unknown>;
  finish: (login: ModelOAuthBegin, signal: AbortSignal) => Promise<ModelCredential | undefined>;
  open: (
    login: ModelOAuthBegin,
    submit: (code: string) => void,
    register: (release: () => void) => void,
  ) => Promise<void>;
  onFinished: (controller: AbortController, saved: ModelCredential) => unknown;
  onError: (error: unknown, phase: "start" | "finish" | "refresh") => void;
  onExpired: () => void;
  clearError?: () => void;
};

/** The request functions belong to the sign-in that started them. UI callbacks
 * follow the current screen, even for a code captured before the next render. */
export function useModelSignIn(options: SignIn) {
  const [oauth, setOauth] = useState<ModelOAuthBegin | null>(null);
  const [oauthPending, setOauthPending] = useState(false);
  const [submittingCode, setSubmittingCode] = useState(false);
  const [pasteCode, setPasteCode] = useState("");
  const ui = useRef(options);
  ui.current = options;
  const controllerRef = useRef<AbortController | null>(null);
  const pendingChoice = useRef<string | null>(null);
  const active = useRef<{
    loginId: string;
    cancel: SignIn["cancel"];
    submitCode: (code: string) => Promise<void>;
    release?: () => void;
    submitting: boolean;
  } | null>(null);
  const reported = useRef(new Set<string>());
  function reportSignInStep(step: AnalyticsModelSignInStep, loginId = active.current?.loginId) {
    const key = `${loginId}:${step}`;
    if (!loginId || reported.current.has(key)) return;
    reported.current.add(key);
    void bestEffort("report sign-in step", options.report(loginId, step));
  }

  const cancelOAuthAttempt = useCallback(
    (reason: ModelSignInCancelReason = "cancelled", reset = true) => {
      const attempt = active.current;
      active.current = null;
      attempt?.release?.();
      cancelModelOAuthAttempt(controllerRef, () => {
        if (reset) {
          setOauth(null);
          setPasteCode("");
          setOauthPending(false);
          setSubmittingCode(false);
        }
      });
      if (attempt) void bestEffort("cancel model sign-in", attempt.cancel(attempt.loginId, reason));
    },
    [],
  );
  useEffect(() => () => cancelOAuthAttempt("left", false), [cancelOAuthAttempt]);

  async function start(choice: string, begin: (signal: AbortSignal) => Promise<ModelOAuthBegin>) {
    // Explicit restarts cancel first. A repeated click must keep the original code valid.
    if (controllerRef.current && pendingChoice.current === choice) return;
    cancelOAuthAttempt("replaced");
    options.clearError?.();
    setOauthPending(true);
    const controller = new AbortController();
    controllerRef.current = controller;
    pendingChoice.current = choice;
    const { signal } = controller;
    const current = () => controllerRef.current === controller && !signal.aborted;
    function close() {
      if (!current()) return;
      active.current?.release?.();
      active.current = null;
      setOauth(null);
      setPasteCode("");
      setSubmittingCode(false);
    }
    function settle() {
      finishModelOAuthAttempt(controllerRef, controller, () => {
        setOauthPending(false);
        setSubmittingCode(false);
      });
    }
    async function finish(login: ModelOAuthBegin) {
      const saved = await options.finish(login, signal);
      if (!current() || !saved) return;
      close();
      try {
        await ui.current.onFinished(controller, saved);
      } catch (error) {
        if (current()) ui.current.onError(error, "refresh");
      }
    }
    function interrupt(error: unknown, phase: "start" | "finish") {
      if (!current()) return;
      const attempt = active.current;
      close();
      if (attempt)
        void bestEffort("interrupt model sign-in", attempt.cancel(attempt.loginId, "interrupted"));
      ui.current.onError(error, phase);
      settle();
    }
    try {
      const login = await begin(signal);
      if (!current()) return;
      const { loginId } = login;
      const attempt = {
        loginId,
        cancel: options.cancel,
        submitting: false,
        async submitCode(value: string) {
          const code = value.trim();
          if (
            !code ||
            login.mode !== "auth-url" ||
            !current() ||
            active.current !== attempt ||
            attempt.submitting
          )
            return;
          attempt.submitting = true;
          setSubmittingCode(true);
          ui.current.clearError?.();
          try {
            await options.submit(loginId, code, signal);
          } catch (error) {
            if (!current()) return;
            attempt.submitting = false;
            setSubmittingCode(false);
            ui.current.onError(error, "finish");
            return;
          }
          if (!current()) return;
          try {
            await finish(login);
            settle();
          } catch (error) {
            interrupt(error, "finish");
          }
        },
      };
      active.current = attempt;
      setOauth(login);
      if (login.mode === "auth-url") {
        await options.open(
          login,
          (code) => void attempt.submitCode(code),
          (release) => {
            if (active.current === attempt) active.current.release = release;
            else release();
          },
        );
      } else {
        await finish(login);
        settle();
      }
    } catch (error) {
      interrupt(error, "start");
    }
  }

  useTimeout(
    () => {
      if (active.current?.submitting || active.current?.loginId !== oauth?.loginId) return;
      cancelOAuthAttempt("interrupted");
      ui.current.onExpired();
    },
    oauth?.mode === "auth-url" ? oauth.expiresInSeconds * 1000 : null,
    oauth?.loginId,
  );

  return {
    oauth,
    oauthPending,
    submittingCode,
    pasteCode,
    setPasteCode,
    start,
    cancelOAuthAttempt,
    reportSignInStep,
    isCurrent: (loginId: string) => active.current?.loginId === loginId,
    submitOAuthCode: async () => {
      if (active.current?.loginId === oauth?.loginId) await active.current?.submitCode(pasteCode);
    },
  };
}
