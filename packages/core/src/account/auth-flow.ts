export type AuthMode = "in" | "up" | "forgot";

/** "start" is the provider chooser, or the form itself on a server without providers;
 * "email" is the form reached from the chooser; "sent" means a reset or verification email went out. */
export type AuthStep = "start" | "email" | "code" | "sent";

export type AuthCapabilityState<C> =
  | { status: "loading" }
  | { status: "ready"; value: C }
  | { status: "failed" };

export type AuthFlowState<C> = {
  mode: AuthMode;
  step: AuthStep;
  capabilities: AuthCapabilityState<C>;
  /** Bumped by a retry so the screen fetches the capabilities again. */
  attempt: number;
  /** Where Back leaves a code or a sent email for: the form the caller was on when it arrived. */
  returnTo: "start" | "email";
};

export type AuthFlowEvent<C> =
  | { type: "load" }
  | { type: "loaded"; capabilities: C }
  | { type: "loadFailed" }
  | { type: "retry" }
  | { type: "switchMode"; mode: AuthMode }
  | { type: "chooseEmail" }
  | { type: "back" }
  | { type: "codeSent" }
  | { type: "emailSent" }
  | { type: "backToSignIn" };

export function initialAuthFlow<C>(mode: AuthMode): AuthFlowState<C> {
  return {
    mode,
    step: "start",
    capabilities: { status: "loading" },
    attempt: 0,
    returnTo: "start",
  };
}

export function authFlow<C>(state: AuthFlowState<C>, event: AuthFlowEvent<C>): AuthFlowState<C> {
  switch (event.type) {
    case "load":
      // A code belongs to the server that sent it, so new capabilities start the form over.
      return {
        ...state,
        step: state.step === "sent" ? "sent" : "start",
        returnTo: "start",
        capabilities: { status: "loading" },
      };
    case "loaded":
      return { ...state, capabilities: { status: "ready", value: event.capabilities } };
    case "loadFailed":
      return { ...state, capabilities: { status: "failed" } };
    case "retry":
      return { ...state, attempt: state.attempt + 1 };
    case "switchMode":
      return state.step === "code" || state.step === "sent"
        ? state
        : { ...state, mode: event.mode };
    case "chooseEmail":
      return state.step === "start" ? { ...state, step: "email" } : state;
    case "back":
      return state.step === "code"
        ? { ...state, step: state.returnTo }
        : state.step === "email"
          ? { ...state, step: "start" }
          : state;
    case "codeSent":
      // A code that lands after the caller moved on to a password reset is not shown.
      return state.mode === "forgot"
        ? state
        : { ...state, step: "code", returnTo: state.step === "email" ? "email" : "start" };
    case "emailSent":
      return { ...state, step: "sent", returnTo: state.step === "email" ? "email" : "start" };
    case "backToSignIn":
      return { ...state, mode: "in", step: state.returnTo };
  }
}

export function authCapabilities<C>(state: AuthFlowState<C>): C | null {
  return state.capabilities.status === "ready" ? state.capabilities.value : null;
}
