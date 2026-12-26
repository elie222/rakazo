import type { AuthInteraction, Credential, OAuthCredential } from "@earendil-works/pi-ai";
import type { RealtimeFanout, SecretStore } from "@rakazo/adapter-kit";
import type { ModelOAuthBegin, SettingsScope } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "@rakazo/db";
import type { PiOAuthEnd, PiOAuthMeasure, PiOAuthPending } from "./pi-oauth-ended.js";

export type PiOAuthConnected = {
  credential: OAuthCredential;
  provider: string;
  /** The connection this sign-in renews; null adds one; undefined is an older app's sign-in. */
  credentialId?: string | null;
  modelId?: string;
  thinkingLevel?: string | null;
  makeDefault?: boolean;
  /** Which copy of the member's models makeDefault sets; omitted means the one that applies. */
  settingsScope?: SettingsScope;
  label?: string;
  mode?: PiOAuthPending["mode"];
  startedAt?: Date;
  measure?: PiOAuthMeasure;
  signal: AbortSignal;
};

/** Saves a finished sign-in's credential where connections are kept. It runs on the API
 *  process that holds the provider exchange, after the request that started it has ended. */
export type PiOAuthPersist<T> = (login: PiOAuthConnected) => Promise<T>;

export type PiOAuthComplete =
  | { status: "pending" }
  | { status: "connected"; provider: string }
  /** The provider is known once a session existed, so the failure can be attributed. */
  | { status: "error"; error: string; provider?: string; measure?: PiOAuthMeasure };

export type PiOAuthFinish<T> =
  | { status: "pending" }
  | { status: "connected"; value: T; provider: string }
  | { status: "error"; error: string; provider?: string; measure?: PiOAuthMeasure };

export type PiOAuthBegin = ModelOAuthBegin;

type WithoutLogin<T> = T extends unknown ? Omit<T, "loginId" | "provider"> : never;
export type PiOAuthStarted = WithoutLogin<PiOAuthBegin>;

export type LoginFn = (
  providerId: string,
  type: "oauth",
  interaction: AuthInteraction,
  options?: { codePage?: boolean; verifier?: string },
) => Promise<Credential>;

export type SignInActor = { userId: string; spaceId: string };

export type SaveCli<T> = (
  connected: (tx: Pick<Prisma.TransactionClient, "modelOAuthSession">, result: T) => Promise<void>,
) => Promise<T>;

export type BeginInput<T> = SignInActor & {
  cliLogin?: (
    authorize: (url: string) => Promise<string>,
    signal: AbortSignal,
  ) => Promise<SaveCli<T>>;
  provider: string;
  persist: PiOAuthPersist<T>;
  credentialId?: string | null;
  modelId?: string;
  thinkingLevel?: string | null;
  makeDefault?: boolean;
  settingsScope?: SettingsScope;
  label?: string;
  /** The client has no loopback listener, so the provider shows the code to paste. */
  codePage?: boolean;
  measure?: PiOAuthMeasure;
  signal?: AbortSignal;
};

/** What another API process needs to finish a sign-in that hands back a code. */
export type HandedOffSignIn = Omit<
  BeginInput<unknown>,
  "userId" | "spaceId" | "signal" | "persist" | "measure" | "cliLogin"
> & {
  verifier: string;
};

/** Where sign-ins and their outcomes are kept, so any API process can report, finish or
 *  cancel one, and a pasted code can be exchanged by whichever process receives it.
 *  Without it sign-ins live in this process only. */
export type PiOAuthHandoffStore = {
  realtime?: RealtimeFanout;
  prisma: Pick<PrismaClient, "modelOAuthSession">;
  secrets: Pick<SecretStore, "put" | "load">;
};

type SessionState = "pending" | "finalizing" | "connected" | "failed";

export type Session<T> = {
  id: string;
  scope: string;
  userId: string;
  spaceId: string;
  provider: string;
  credentialId?: string | null;
  modelId?: string;
  thinkingLevel?: string | null;
  makeDefault?: boolean;
  settingsScope?: SettingsScope;
  label?: string;
  /** Set once the provider gave a link or code. */
  mode?: PiOAuthPending["mode"];
  startedAt: Date;
  measure?: PiOAuthMeasure;
  persist: PiOAuthPersist<T>;
  abort: AbortController;
  state: SessionState;
  result?: T;
  error?: string;
  /** Resolves once begin or resume has stored the sign-in's row, or found it cannot. */
  setup: ReturnType<typeof deferred<void>>;
  finishing?: Promise<void>;
  stopCliSubscription?: () => Promise<void>;
  // auth-url flows: resolves the runtime's "paste the redirect URL" prompt.
  submitCode?: (input: string) => void;
  codeSubmitted?: boolean;
  /** A row in the store holds this sign-in. */
  stored?: boolean;
  /** This process exchanges with the provider and renews the row's lease. */
  lease?: ReturnType<typeof setInterval>;
  expiresTimer?: ReturnType<typeof setTimeout>;
  /** The expiry timer fired while the credential was being saved. */
  expired?: boolean;
  /** Why it was stopped, for a row stored only after that. */
  stoppedAs?: PiOAuthEnd["reason"];
  /** The app left while the person could still approve the code elsewhere. */
  left?: boolean;
};

export type Outcome<T> =
  | { status: "pending"; savingCli?: boolean }
  | { status: "connected"; provider: string; value: T }
  | { status: "failed"; provider: string; error: string; measure?: PiOAuthMeasure };

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A pasted-code sign-in the user has to correct or start again. */
export class ModelSignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelSignInError";
  }
}
