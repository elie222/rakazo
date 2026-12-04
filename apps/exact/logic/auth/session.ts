import type {
  AuthCapabilities,
  SignupAttribution,
  SIGNUP_SURFACE_HEADER as SignupSurfaceHeader,
} from "@rakazo/contracts";
import {
  EXACT_SIGN_IN_CALLBACK_URL,
  signInProviderGroups,
  signInProviders,
} from "@rakazo/contracts/auth";
import { signupRequiresEmailVerification } from "@rakazo/core/signup-policy";
import type { Result, Sources, Storage, Store } from "../../app.contract.d.ts";
import {
  ApiError,
  auth,
  isUnauthorized,
  KEPT,
  normalizeServer,
  Refusal,
  reply,
  rethrowBake,
  rpc,
  serverBase,
} from "../api/client.ts";
import { forgetArtifacts } from "../files/artifacts.ts";
import { forgetInbox } from "../inbox/inbox.ts";
import { forgetPictures } from "../thread/attachments.ts";
import { forgetDrafts } from "../thread/drafts.ts";
import { forgetThreads } from "../thread/thread-store.ts";
import { detachVoiceCall, forgetVoiceCall } from "../thread/voice-call.ts";

type Session = Result<"session">;
type Profile = Pick<
  Session,
  "name" | "email" | "modelPicker" | "sounds" | "billingEnabled" | "phoneCallsEnabled"
>;
type StoredProfile = Profile & { userId: string };
type Me = {
  userId: string;
  name: string;
  email: string;
  billingEnabled?: boolean;
  phoneCallsEnabled?: boolean;
  chatPreferences?: { composerModelPicker: boolean | null; notificationSounds?: boolean | null };
};

const NO_PROFILE: Profile = {
  name: "",
  email: "",
  modelPicker: false,
  sounds: false,
  billingEnabled: false,
  phoneCallsEnabled: false,
};

function signedOut(store: Store): Session {
  return { signedIn: false, server: serverBase(store), ...NO_PROFILE };
}

function storedProfile(store: Store): Partial<StoredProfile> {
  try {
    return (JSON.parse(store.get(KEPT.profile) ?? "{}") as Partial<StoredProfile> | null) ?? {};
  } catch {
    return {};
  }
}

export function keptUserId(store: Store): string | undefined {
  const { userId } = storedProfile(store);
  return typeof userId === "string" && userId.length > 0 ? userId : undefined;
}

function keptProfile(store: Store): Profile {
  const kept = storedProfile(store);
  return {
    name: String(kept.name ?? ""),
    email: String(kept.email ?? ""),
    modelPicker: kept.modelPicker === true,
    sounds: kept.sounds === true,
    billingEnabled: kept.billingEnabled === true,
    phoneCallsEnabled: kept.phoneCallsEnabled === true,
  };
}

/** Who is signed in, and whether they show the model picker in chat, as kept for the next launch. */
export function profileOf(me: Me): StoredProfile {
  return {
    userId: me.userId,
    name: me.name,
    email: me.email,
    modelPicker: me.chatPreferences?.composerModelPicker === true,
    sounds: me.chatPreferences?.notificationSounds === true,
    billingEnabled: me.billingEnabled === true,
    phoneCallsEnabled: me.phoneCallsEnabled === true,
  };
}

/** Who is signed in, as the server knows them, kept for a launch that cannot reach it. */
export async function readProfile(store: Store): Promise<StoredProfile> {
  const token = store.get(KEPT.token);
  const me = await rpc(store, "me", {}, { space: null });
  const profile = profileOf(me);
  // An answer about a session that has since been replaced is not kept for the new one.
  if (store.get(KEPT.token) === token) store.set(KEPT.profile, JSON.stringify(profile));
  return profile;
}

export async function forgetSession(store: Store, storage: Storage): Promise<void> {
  detachVoiceCall();
  store.forget(KEPT.token);
  store.forget(KEPT.profile);
  store.forget(KEPT.space);
  store.forget(KEPT.chats);
  store.forget(KEPT.providerSignIn);
  store.forget(KEPT.calendarSignIn);
  forgetInbox();
  forgetThreads();
  forgetArtifacts();
  await forgetPictures(storage);
  await forgetDrafts(storage);
}

function reportAuthFailure(message: string, error: unknown): void {
  rethrowBake(error);
  console.warn(message, error instanceof ApiError ? error.status : "Unexpected error");
}

type SessionBody = { token?: string | null };

/** Starts a session through an auth route; false when the server waits for the email to be confirmed. */
async function startSession(
  store: Store,
  storage: Storage,
  base: string,
  route: "sign-in/email" | "sign-up/email" | "sign-in/email-otp",
  body: Record<string, string>,
  headers?: Record<string, string>,
): Promise<boolean> {
  const answer = await auth<SessionBody>(
    store,
    route,
    { method: "POST", body },
    { base, token: null, headers },
  );
  if (route === "sign-up/email" && signupRequiresEmailVerification(answer.body)) return false;
  await keepSession(store, storage, base, issuedToken(answer));
  return true;
}

/** The session token a sign-in answered with: its header, or the body of an older server. */
export function issuedToken(answer: {
  body: { token?: string | null };
  headers: Headers;
}): string | null | undefined {
  const header = answer.headers.get("set-auth-token");
  return header ? decodeURIComponent(header) : answer.body.token;
}

async function keepSession(
  store: Store,
  storage: Storage,
  base: string,
  token: string | null | undefined,
): Promise<void> {
  if (!token) throw new Refusal("The server did not start a session.");
  const previous = { base: serverBase(store), token: store.get(KEPT.token) };
  if (previous.token) {
    await forgetVoiceCall(store, storage, previous.base, previous.token);
    if (store.get(KEPT.token) !== previous.token || serverBase(store) !== previous.base)
      throw new Refusal("The session changed. Sign in again.");
  }
  await forgetSession(store, storage);
  if (store.get(KEPT.token)) throw new Refusal("The session changed. Sign in again.");
  store.set(KEPT.server, base);
  store.set(KEPT.token, token);
}

type StartedSignIn = { attempt: string; server: string; verifier: string };

/** The provider sign-in this app started, kept so a relaunch during it still finishes it. */
function startedSignIn(store: Store): StartedSignIn | null {
  try {
    const kept = JSON.parse(store.get(KEPT.providerSignIn) ?? "null");
    return typeof kept?.attempt === "string" &&
      typeof kept?.server === "string" &&
      typeof kept?.verifier === "string"
      ? kept
      : null;
  } catch {
    return null;
  }
}

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/** The secret only this app holds, and the hash of it the server keeps until the return. */
async function signInProof(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: base64url(new Uint8Array(digest)) };
}

function parsedUrl(text: string, base?: string): URL | null {
  try {
    return new URL(text, base);
  } catch {
    return null;
  }
}

const SIGN_IN_ERRORS: Record<string, string> = {
  access_denied: "Sign-in was cancelled.",
  signup_disabled: "This server does not allow new accounts.",
  account_not_linked: "Sign in with your password first, then link this account in settings.",
};

// Exact bundles only types from @rakazo/contracts; typing the literal against it keeps them in step.
const SIGNUP_SURFACE_HEADER: typeof SignupSurfaceHeader = "x-rakazo-signup-surface";

/** The sign-up surface the server records, as web and mobile send it. */
function signupSurface(platform: string): NonNullable<SignupAttribution["surface"]> {
  if (platform === "macos") return "desktop";
  if (platform === "ios" || platform === "android") return platform;
  return "web";
}

export async function capabilities(
  store: Store,
  server: string,
): Promise<{ base: string; body: AuthCapabilities }> {
  const base = normalizeServer(server);
  if (!base) throw new Refusal("Enter your server’s address.");
  const { body } = await auth<AuthCapabilities>(
    store,
    "capabilities",
    { method: "GET" },
    { base, token: null },
  );
  return { base, body };
}

/** A sign-in's outcome: `checkEmail` when the account waits for its email to be confirmed. */
async function entered(work: () => Promise<boolean>): Promise<Result<"signIn">> {
  let started = true;
  const { error } = await reply(async () => {
    started = await work();
  });
  return { error, checkEmail: error === "" && !started };
}

export const sessionSources: Pick<
  Sources,
  | "session"
  | "checkSession"
  | "signInOptions"
  | "startProviderSignIn"
  | "finishProviderSignIn"
  | "sendSignInCode"
  | "signInWithCode"
  | "signIn"
  | "signInDemo"
  | "signUp"
  | "requestPasswordReset"
  | "signOut"
> = {
  // A kept token is trusted until the server refuses it, so the app opens signed in, with the
  // saved chat list, without waiting for the network. `checkSession` asks the server afterwards.
  session: (_args, store) =>
    store.get(KEPT.token)
      ? { signedIn: true, server: serverBase(store), ...keptProfile(store) }
      : signedOut(store),

  checkSession: async (_args, store, storage) => {
    const token = store.get(KEPT.token);
    if (!token) return { changed: false };
    const base = serverBase(store);
    const kept = keptProfile(store);
    try {
      const me = await rpc(store, "me", {}, { base, space: null, token });
      // An answer about a session that has since been replaced says nothing about the new one.
      if (store.get(KEPT.token) !== token || serverBase(store) !== base) return { changed: false };
      const now = profileOf(me);
      store.set(KEPT.profile, JSON.stringify(now));
      return {
        changed:
          now.name !== kept.name ||
          now.email !== kept.email ||
          now.modelPicker !== kept.modelPicker ||
          now.billingEnabled !== kept.billingEnabled ||
          now.phoneCallsEnabled !== kept.phoneCallsEnabled ||
          now.sounds !== kept.sounds,
      };
    } catch (error) {
      rethrowBake(error);
      if (!isUnauthorized(error)) {
        reportAuthFailure("Could not check the saved session.", error);
        return { changed: false };
      }
      // A refusal of a session that has since been replaced says nothing about the new one.
      if (store.get(KEPT.token) !== token || serverBase(store) !== base) return { changed: false };
      await forgetSession(store, storage);
      return { changed: true };
    }
  },

  signInOptions: async ([server], store) => {
    const none = {
      demo: false,
      signUp: false,
      reset: false,
      password: true,
      emailCode: false,
      providers: [],
      secondary: [],
    };
    try {
      const { body } = await capabilities(store, server);
      const { primary, secondary } = signInProviderGroups(signInProviders(body));
      const row = ({ id, name }: { id: string; name: string }) => ({ id, name });
      return {
        demo: body.demoAccount != null,
        signUp: body.passwordAuth && body.registrationOpen !== false,
        reset: body.passwordAuth && body.passwordReset && body.resetUrl != null,
        password: body.passwordAuth,
        emailCode: body.passwordAuth && body.emailCode === true,
        providers: primary.map(row),
        secondary: secondary.map(row),
      };
    } catch (error) {
      if (!(error instanceof Refusal)) reportAuthFailure("Sign-in options unavailable.", error);
      return none;
    }
  },

  // The server starts the provider's sign-in, and its authorization proxy opens it in the browser
  // with the state cookie the browser lacks. The provider returns to the app's own scheme.
  startProviderSignIn: async ([server, provider, platform], store) => {
    let url = "";
    const { error } = await reply(async () => {
      const base = normalizeServer(server);
      if (!base) throw new Refusal("Enter your server’s address.");
      // Any app can open the return link, so it carries an attempt only this one knows, and a
      // code the server exchanges only for the verifier behind this challenge.
      const attempt = crypto.randomUUID();
      const { verifier, challenge } = await signInProof();
      const callbackURL = `${EXACT_SIGN_IN_CALLBACK_URL}?${new URLSearchParams({ attempt, challenge })}`;
      const { body, headers } = await auth<{ url?: string }>(
        store,
        "sign-in/social",
        {
          method: "POST",
          body: { provider, callbackURL, errorCallbackURL: callbackURL, disableRedirect: true },
        },
        {
          base,
          token: null,
          headers: {
            "x-skip-oauth-proxy": "true",
            [SIGNUP_SURFACE_HEADER]: signupSurface(platform),
          },
        },
      );
      const authorization = parsedUrl(body.url ?? "");
      if (authorization?.protocol !== "https:" || !authorization.searchParams.get("state"))
        throw new Refusal("Could not continue.");
      const params = new URLSearchParams({ authorizationURL: authorization.href });
      const state = headers
        .get("set-cookie")
        ?.match(/(?:^|,\s*)(?:__Secure-)?better-auth\.oauth_state=([^;,]*)/)?.[1];
      if (state) params.set("oauthState", decodeURIComponent(state));
      store.set(KEPT.providerSignIn, JSON.stringify({ attempt, server: base, verifier }));
      url = `${base}/api/auth/expo-authorization-proxy?${params}`;
    });
    return { error, url };
  },

  finishProviderSignIn: ([location], store, storage) =>
    entered(async () => {
      const params = parsedUrl(location, "app:/")?.searchParams ?? new URLSearchParams();
      const failure = params.get("error");
      if (failure) throw new Refusal(SIGN_IN_ERRORS[failure] ?? "Could not sign in.");
      const started = startedSignIn(store);
      // A link this app did not start must not spend the attempt of a sign-in still under way.
      if (!started || params.get("attempt") !== started.attempt)
        throw new Refusal("Sign-in did not return a session.");
      store.forget(KEPT.providerSignIn);
      const code = params.get("code");
      if (!code) throw new Refusal("Sign-in did not return a session.");
      const base = started.server;
      const { body } = await auth<{ token?: string }>(
        store,
        "exact-sign-in/exchange",
        { method: "POST", body: { code, verifier: started.verifier } },
        { base, token: null },
      );
      const token = body.token;
      await keepSession(store, storage, base, token);
      return true;
    }),

  sendSignInCode: ([server, email], store) =>
    reply(async () => {
      const base = normalizeServer(server);
      if (!base) throw new Refusal("Enter your server’s address.");
      await auth(
        store,
        "email-otp/send-verification-otp",
        { method: "POST", body: { email: email.trim(), type: "sign-in" } },
        { base, token: null },
      );
    }),

  // A code also creates the account, named as a sign-up names it.
  signInWithCode: ([server, email, code, name, creating, platform], store, storage) =>
    entered(async () => {
      const base = normalizeServer(server);
      if (!base) throw new Refusal("Enter your server’s address.");
      const address = email.trim();
      return startSession(
        store,
        storage,
        base,
        "sign-in/email-otp",
        {
          email: address,
          otp: code.trim(),
          ...(creating ? { name: name.trim() || address.split("@")[0] || "User" } : {}),
        },
        { [SIGNUP_SURFACE_HEADER]: signupSurface(platform) },
      );
    }),

  signIn: ([server, email, password], store, storage) =>
    entered(async () => {
      const base = normalizeServer(server);
      if (!base) throw new Refusal("Enter your server’s address.");
      return startSession(store, storage, base, "sign-in/email", {
        email: email.trim(),
        password,
      });
    }),

  signInDemo: ([server], store, storage) =>
    entered(async () => {
      const { base, body } = await capabilities(store, server);
      if (!body.demoAccount) throw new Refusal("This server has no demo account.");
      return startSession(store, storage, base, "sign-in/email", body.demoAccount);
    }),

  signUp: ([server, name, email, password, platform], store, storage) =>
    entered(async () => {
      const base = normalizeServer(server);
      if (!base) throw new Refusal("Enter your server’s address.");
      const address = email.trim();
      return startSession(
        store,
        storage,
        base,
        "sign-up/email",
        {
          email: address,
          password,
          name: name.trim() || address.split("@")[0] || "User",
        },
        { [SIGNUP_SURFACE_HEADER]: signupSurface(platform) },
      );
    }),

  requestPasswordReset: ([server, email], store) =>
    reply(async () => {
      const { base, body } = await capabilities(store, server);
      if (!body.passwordReset || !body.resetUrl)
        throw new Refusal("Password recovery is not configured for this server");
      await auth(
        store,
        "request-password-reset",
        { method: "POST", body: { email: email.trim(), redirectTo: body.resetUrl } },
        { base, token: null },
      );
    }),

  signOut: (_args, store, storage) =>
    reply(async () => {
      const token = store.get(KEPT.token);
      if (!token) return;
      const base = serverBase(store);
      await forgetVoiceCall(store, storage, base, token);
      if (store.get(KEPT.token) !== token || serverBase(store) !== base)
        throw new Refusal("The session changed. Try signing out again.");
      try {
        await auth(store, "sign-out", { method: "POST", body: {} }, { base, token });
      } catch (error) {
        reportAuthFailure("Server sign-out failed.", error);
      }
      if (store.get(KEPT.token) !== token || serverBase(store) !== base)
        throw new Refusal("The session changed. Try signing out again.");
      await forgetSession(store, storage);
    }),
};
