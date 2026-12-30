import type { AdapterContext } from "./types.js";

/** What a computer's shell needs to send its HTTPS calls through the proxy. Holds the credential. */
export interface CredentialProxySession {
  /** Exported into every shell command: the proxy's address, certificate paths and credential. */
  env: Record<string, string>;
  /**
   * The provider's own settings for its tools, such as its address and credential, which the
   * owner may set otherwise. Exported together, by the command's own shell after its startup
   * files, and only when no variable under any of these names or with `defaultEnvPrefix` is set
   * by the vault, the computer or those files, the credential's apart: so the provider's
   * credential never goes with the owner's address, nor the owner's key to the provider's. The
   * setup always gets them.
   */
  defaultEnv?: Record<string, string>;
  /**
   * The prefix every setting of the provider's own tools has, such as `PROXY_`, for the ones
   * `defaultEnv` does not hold (an owner's own key). The proxy's credential variable is not one.
   * The shell reads only the names it has with it, never their values.
   */
  defaultEnvPrefix?: string;
  /**
   * A POSIX shell line run with `defaultEnv` and `env` before a computer's first command: it puts the proxy's
   * certificates in place, and returns at once when they already are.
   */
  setupCommand: string;
  /** When the provider stops taking the credential (null: only when someone ends it). */
  expiresAt: Date | null;
}

/** A sign-up the person approves on the provider's own page. It ends with a new credential. */
export interface CredentialProxySignUp {
  verificationUrl: string;
  /** What the person types on that page. */
  userCode: string;
  expiresAt: Date;
  /**
   * The new credential once the person approves, and when the provider stops taking it (null:
   * only when someone ends it). Throws `CredentialProxySignUpEnded` when they refuse or the
   * sign-up expires; after any other error it can be called again while it lasts.
   */
  wait(signal: AbortSignal): Promise<{ credential: string; expiresAt: Date | null }>;
}

/**
 * A service that keeps a bot's API keys and adds them to the HTTPS calls its computer makes, so
 * the keys never reach the computer. A bot reaches it with one credential, saved in the vault
 * as a command variable.
 */
export interface CredentialProxyProvider {
  readonly id: string;
  readonly displayName: string;
  /** The vault item holding a bot's credential, exported as its command variable. */
  readonly credentialName: string;
  /**
   * Throws `CredentialProxyRefused` when the provider no longer accepts this credential, and
   * `CredentialProxyPaused` when it holds it for now and takes it again by itself later.
   */
  session(credential: string, context: AdapterContext): Promise<CredentialProxySession>;
  /** Starts a sign-up for a new credential, named for the bot that will use it. */
  signUp(request: { name: string }, context: AdapterContext): Promise<CredentialProxySignUp>;
}

/** The provider no longer accepts the credential, such as after it ended or was disconnected. */
export class CredentialProxyRefused extends Error {
  constructor(options?: ErrorOptions) {
    super("The credential proxy refused this credential", options);
    this.name = "CredentialProxyRefused";
  }
}

/**
 * The value is no credential of the kind the provider takes, such as another key of its own, so it
 * was never sent. No ended connection either: a new one would replace the owner's key.
 */
export class CredentialProxyWrongKind extends CredentialProxyRefused {
  constructor(options?: ErrorOptions) {
    super(options);
    this.name = "CredentialProxyWrongKind";
  }
}

/**
 * The provider holds the credential for now, such as while what started it (the person who
 * connected it, for one) cannot use its keys, and takes it again by itself once it can.
 * Connecting again does not help.
 */
export class CredentialProxyPaused extends Error {
  constructor(options?: ErrorOptions) {
    super("The credential proxy paused this credential", options);
    this.name = "CredentialProxyPaused";
  }
}

/** The person refused the sign-up, or it expired before they approved it. */
export class CredentialProxySignUpEnded extends Error {
  constructor(
    readonly reason: "denied" | "expired",
    options?: ErrorOptions,
  ) {
    super(
      `The credential proxy sign-up ${reason === "denied" ? "was refused" : "expired"}`,
      options,
    );
    this.name = "CredentialProxySignUpEnded";
  }
}
