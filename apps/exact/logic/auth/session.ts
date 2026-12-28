import type {
  AccountSecurity,
  AuthCapabilities,
  SignupAttribution,
  SIGNUP_SURFACE_HEADER as SignupSurfaceHeader,
} from "@rakazo/contracts";
import {
  EXACT_SIGN_IN_CALLBACK_URL,
  signInProviderGroups,
  signInProviders,
} from "@rakazo/contracts/auth";
import { parseLabs } from "@rakazo/contracts/labs";
import { parsePhonePairingUrl } from "@rakazo/contracts/phone-pairing";
import { signupRequiresEmailVerification } from "@rakazo/core/signup-policy";
import { bestEffort } from "@rakazo/logging/best-effort";
import * as z from "zod";
import type { Result, Sources, Storage, Store } from "../../app.contract.d.ts";
import {
  ApiError,
  auth,
  decodedValue,
  isUnauthorized,
  KEPT,
  normalizeServer,
  Refusal,
  reply,
  rethrowBake,
  rpc,
  serverBase,
  serverRequest,
} from "../api/client.ts";
import { forgetAvatarPhotos, renewAvatarPhotoSession } from "../bots/avatar-photo.ts";
import { forgetArtifacts } from "../files/artifacts.ts";
import { forgetInbox } from "../inbox/inbox.ts";
import { forgetAuditExports } from "../organizations/activity.ts";
import { forgetPagePreviews } from "../pages/page-previews.ts";
import { forgetPictures } from "../thread/attachments.ts";
import { forgetDrafts } from "../thread/drafts.ts";
import { forgetThreads } from "../thread/thread-store.ts";
import { detachVoiceCall, forgetVoiceCall } from "../thread/voice-call.ts";
import { localStatus } from "./local-host.ts";

type Session = Result<"session">;
type Profile = Pick<
  Session,
  | "name"
  | "email"
  | "modelPicker"
  | "sounds"
  | "billingEnabled"
  | "labsAvailable"
  | "walletProvider"
  | "walletProviderId"
  | "phoneCallsEnabled"
>;
type Me = {
  botAvatarSet?: string | null;
  name: string;
  email: string;
  billingEnabled?: boolean;
  labsAvailable?: readonly string[];
  paymentWalletProvider?: { id: string; name: string } | null;
  phoneCallsEnabled?: boolean;
  maxUploadSizeBytes?: number;
  chatPreferences?: { composerModelPicker: boolean | null; notificationSounds?: boolean | null };
};

const NO_PROFILE: Profile = {
  name: "",
  email: "",
  modelPicker: false,
  sounds: false,
  billingEnabled: false,
  labsAvailable: false,
  walletProvider: "",
  walletProviderId: "",
  phoneCallsEnabled: false,
};

function signedOut(store: Store): Session {
  return { signedIn: false, server: serverBase(store), ...NO_PROFILE };
}

const keptProfileSchema = z
  .object({
    name: z.string(),
    email: z.string(),
    modelPicker: z.boolean(),
    botAvatarSet: z.string(),
    sounds: z.boolean(),
    billingEnabled: z.boolean(),
    labsAvailable: z.boolean(),
    walletProvider: z.string(),
    walletProviderId: z.string(),
    phoneCallsEnabled: z.boolean(),
  })
  .partial();

export function keptProfile(store: Store): Profile & { botAvatarSet?: string } {
  try {
    const kept = keptProfileSchema.safeParse(JSON.parse(store.get(KEPT.profile) ?? "{}"));
    return kept.success ? { ...NO_PROFILE, ...kept.data } : NO_PROFILE;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return NO_PROFILE;
  }
}

/** Who is signed in, and whether they show the model picker in chat, as kept for the next launch. */
export function profileOf(
  me: Me,
): Profile & { maxUploadSizeBytes?: number; botAvatarSet?: string } {
  return {
    name: me.name,
    email: me.email,
    botAvatarSet: me.botAvatarSet ?? undefined,
    modelPicker: me.chatPreferences?.composerModelPicker === true,
    sounds: me.chatPreferences?.notificationSounds === true,
    billingEnabled: me.billingEnabled === true,
    labsAvailable: parseLabs(me.labsAvailable).length > 0,
    walletProvider: me.paymentWalletProvider?.name ?? "",
    walletProviderId: me.paymentWalletProvider?.id ?? "",
    phoneCallsEnabled: me.phoneCallsEnabled === true,
    maxUploadSizeBytes: me.maxUploadSizeBytes,
  };
}

/** Who is signed in, as the server knows them, kept for a launch that cannot reach it. */
export async function readProfile(store: Store): Promise<Profile & { userId: string }> {
  const token = store.get(KEPT.token);
  const me = await rpc(store, "me", {}, { space: null });
  const profile = profileOf(me);
  // An answer about a session that has since been replaced is not kept for the new one.
  if (store.get(KEPT.token) === token) store.set(KEPT.profile, JSON.stringify(profile));
  return { ...profile, userId: me.userId };
}

export async function forgetSession(
  store: Store,
  storage: Storage,
  keepIncoming = false,
): Promise<void> {
  detachVoiceCall();
  if (store.has(KEPT.hosted)) store.forget(KEPT.server);
  store.forget(KEPT.hosted);
  store.forget(KEPT.token);
  store.forget(KEPT.profile);
  store.forget(KEPT.space);
  store.forget(KEPT.chats);
  store.forget(KEPT.organizationSpaces);
  store.forget(KEPT.providerSignIn);
  store.forget(KEPT.calendarSignIn);
  store.forget(KEPT.mcpSignIns);
  forgetAvatarPhotos();
  forgetInbox();
  forgetThreads();
  forgetPagePreviews();
  forgetArtifacts();
  await Promise.all([
    forgetDrafts(storage, keepIncoming),
    forgetPictures(storage),
    bestEffort("clear temporary organization activity exports", forgetAuditExports(storage)),
  ]);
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
  hosted = false,
): Promise<boolean> {
  const answer = await auth<SessionBody>(
    store,
    route,
    { method: "POST", body },
    { base, token: null, headers },
  );
  if (route === "sign-up/email" && signupRequiresEmailVerification(answer.body)) return false;
  await keepSession(store, storage, base, issuedToken(answer), hosted);
  return true;
}

/** The session token a sign-in answered with: its header, or the body of an older server. */
export function issuedToken(answer: {
  body: { token?: string | null };
  headers: Headers;
}): string | null | undefined {
  const header = answer.headers.get("set-auth-token");
  // A malformed header decodes to "" and falls back to the body token an older server sends.
  const decoded = header ? decodedValue(header) : "";
  return decoded || answer.body.token;
}

async function keepSession(
  store: Store,
  storage: Storage,
  base: string,
  token: string | null | undefined,
  hosted = false,
): Promise<void> {
  if (!token) throw new Refusal("The server did not start a session.");
  const previous = { base: serverBase(store), token: store.get(KEPT.token) };
  if (previous.token) {
    await forgetVoiceCall(store, storage, previous.base, previous.token);
    if (store.get(KEPT.token) !== previous.token || serverBase(store) !== previous.base)
      throw new Refusal("The session changed. Sign in again.");
  }
  await forgetSession(store, storage, !previous.token);
  if (store.get(KEPT.token)) throw new Refusal("The session changed. Sign in again.");
  store.set(KEPT.server, base);
  if (hosted) store.set(KEPT.hosted, base);
  store.set(KEPT.token, token);
}

const accountVerification = z.object({
  accountId: z.string(),
  tokenHash: z.string(),
});
const vaultVerification = accountVerification.extend({
  spaceId: z.string(),
  item: z.string(),
  edit: z.boolean(),
});
const webhookDestination = z.object({
  kind: z.enum(["bot", "group"]),
  chatId: z.string().min(1),
  botId: z.string().min(1),
  space: z.string().min(1),
  visit: z.string().min(1),
});
const NO_WEBHOOK_DESTINATION = { kind: "", chatId: "", botId: "", space: "", visit: "" };
const startedSignInSchema = z.object({
  attempt: z.string(),
  server: z.string(),
  verifier: z.string(),
  vault: vaultVerification.optional(),
  identity: accountVerification.optional(),
  linking: z.boolean().optional(),
  linkProvider: z.string().min(1).optional(),
  returnToAccount: z.boolean().optional(),
  webhook: webhookDestination.optional(),
});
type StartedSignIn = z.infer<typeof startedSignInSchema>;
type AccountVerification = z.infer<typeof accountVerification>;
type VaultDestination = Pick<z.infer<typeof vaultVerification>, "spaceId" | "item" | "edit">;
type WebhookDestination = z.infer<typeof webhookDestination>;
type VerificationDestination = {
  linking?: boolean;
  linkProvider?: string;
  returnToAccount?: boolean;
  vault?: VaultDestination;
  webhook?: WebhookDestination;
  signal?: AbortSignal;
};

const pendingWebhookSignIns = new Map<string, Set<AbortController>>();

function trackWebhookSignIn(target: WebhookDestination) {
  const key = JSON.stringify(target);
  const pending = pendingWebhookSignIns.get(key) ?? new Set<AbortController>();
  const controller = new AbortController();
  pending.add(controller);
  pendingWebhookSignIns.set(key, pending);
  return {
    signal: controller.signal,
    finish() {
      pending.delete(controller);
      if (!pending.size) pendingWebhookSignIns.delete(key);
    },
  };
}

/** The provider sign-in this app started, kept so a relaunch during it still finishes it. */
function startedSignIn(store: Store): StartedSignIn | null {
  try {
    const kept = startedSignInSchema.safeParse(
      JSON.parse(store.get(KEPT.providerSignIn) ?? "null"),
    );
    return kept.success ? kept.data : null;
  } catch {
    return null;
  }
}

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

export async function signInHash(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return base64url(new Uint8Array(digest));
}

/** The secret only this app holds, and the hash of it the server keeps until the return. */
async function signInProof(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  return { verifier, challenge: await signInHash(verifier) };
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

// The provider browser needs the server’s state cookie. Sign-in also returns a bound code.
async function beginProviderSignIn(
  store: Store,
  base: string,
  provider: string,
  platform: string,
  verification?: VerificationDestination & { token: string; account: AccountVerification },
): Promise<string> {
  if (verification?.signal?.aborted) return "";
  const attempt = crypto.randomUUID();
  const linking = verification?.linking === true;
  const { verifier, challenge } = linking ? { verifier: "", challenge: "" } : await signInProof();
  const callback = new URL(EXACT_SIGN_IN_CALLBACK_URL);
  if (verification) callback.hostname = "vault-confirm";
  callback.search = new URLSearchParams({
    attempt,
    ...(challenge ? { challenge } : {}),
  }).toString();
  const callbackURL = callback.href;
  const { body, headers } = await auth<{ url?: string }>(
    store,
    linking ? "link-social" : "sign-in/social",
    {
      method: "POST",
      body: {
        provider,
        callbackURL,
        errorCallbackURL: callbackURL,
        disableRedirect: true,
        ...(verification && !linking ? { additionalData: { reauthenticate: true } } : {}),
      },
    },
    {
      base,
      token: verification?.token ?? null,
      headers: {
        "x-skip-oauth-proxy": "true",
        [SIGNUP_SURFACE_HEADER]: signupSurface(platform),
      },
    },
  );
  if (verification?.signal?.aborted) return "";
  const authorization = parsedUrl(body.url ?? "");
  if (authorization?.protocol !== "https:" || !authorization.searchParams.get("state"))
    throw new Refusal("Could not continue.");
  if (verification && !sameSession(store, base, verification.token))
    throw new Refusal("The session changed. Try again.");
  const params = new URLSearchParams({ authorizationURL: authorization.href });
  const state = headers
    .get("set-cookie")
    ?.match(/(?:^|,\s*)(?:__Secure-)?better-auth\.oauth_state=([^;,]*)/)?.[1];
  // A malformed escape leaves the cookie unusable; refuse instead of throwing a raw URIError.
  if (state) {
    const oauthState = decodedValue(state);
    if (!oauthState) throw new Refusal("Could not continue.");
    params.set("oauthState", oauthState);
  }
  store.set(
    KEPT.providerSignIn,
    JSON.stringify({
      attempt,
      server: base,
      verifier,
      identity: verification?.account,
      linking: linking || undefined,
      linkProvider: verification?.linkProvider,
      returnToAccount: verification?.returnToAccount,
      vault: verification?.vault && { ...verification.account, ...verification.vault },
      webhook: verification?.webhook,
    }),
  );
  return `${base}/api/auth/expo-authorization-proxy?${params}`;
}

function sameSession(store: Store, base: string, token: string): boolean {
  return store.get(KEPT.token) === token && serverBase(store) === base;
}

export const IDENTITY_SIGN_IN_UNAVAILABLE =
  "Open Rakazo Exact on iPhone or Mac to confirm your identity.";

export function supportsIdentitySignIn(platform: string): boolean {
  return platform === "ios" || platform === "macos";
}

async function startIdentitySignIn(
  store: Store,
  platform: string,
  destination: VerificationDestination,
) {
  let url = "";
  const { error } = await reply(async () => {
    const base = serverBase(store);
    const token = store.get(KEPT.token);
    if (!token) throw new Refusal("Sign in again.");
    const { userId: accountId } = await rpc(store, "me", {}, { base, token, space: null });
    const tokenHash = await signInHash(token);
    if (!sameSession(store, base, token)) throw new Refusal("The session changed. Try again.");
    url = await beginProviderSignIn(store, base, destination.linkProvider ?? "oidc", platform, {
      token,
      account: { accountId, tokenHash },
      ...destination,
    });
  });
  return { url, error };
}

async function exchangeProviderCode(
  store: Store,
  params: URLSearchParams,
  started: StartedSignIn,
): Promise<string> {
  const failure = params.get("error");
  if (failure) throw new Refusal(SIGN_IN_ERRORS[failure] ?? "Could not sign in.");
  const code = params.get("code");
  if (!code) throw new Refusal("Sign-in did not return a session.");
  const { body } = await auth<{ token?: string }>(
    store,
    "exact-sign-in/exchange",
    { method: "POST", body: { code, verifier: started.verifier } },
    { base: started.server, token: null },
  );
  if (!body.token) throw new Refusal("The server did not start a session.");
  return body.token;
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

function pairingTarget(link: string) {
  const target = parsePhonePairingUrl(link);
  if (!target.ok) throw new Refusal("Paste a valid pairing link from your computer.");
  if (normalizeServer(target.server) !== target.server)
    throw new Refusal("Check the server address on your computer.");
  return target;
}

export const sessionSources: Pick<
  Sources,
  | "session"
  | "checkSession"
  | "signInOptions"
  | "startProviderSignIn"
  | "finishProviderSignIn"
  | "startVaultSignIn"
  | "startAccountIdentitySignIn"
  | "startAccountSettingsSignIn"
  | "startAccountSignInLink"
  | "startRoutineWebhookSignIn"
  | "cancelRoutineWebhookSignIn"
  | "finishVaultSignIn"
  | "sendSignInCode"
  | "signInWithCode"
  | "signIn"
  | "signInDemo"
  | "reviewPairing"
  | "pairPhone"
  | "signUp"
  | "requestPasswordReset"
  | "signOut"
> = {
  // A kept token is trusted until the server refuses it, so the app opens signed in, with the
  // saved chat list, without waiting for the network. `checkSession` asks the server afterwards.
  session: (_args, store, _storage, native) => {
    if (native?.available) native.watch("local-host");
    if (!store.get(KEPT.token)) return signedOut(store);
    const { botAvatarSet: _avatarSet, ...profile } = keptProfile(store);
    return { signedIn: true, server: serverBase(store), ...profile };
  },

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
          now.labsAvailable !== kept.labsAvailable ||
          now.walletProvider !== kept.walletProvider ||
          now.walletProviderId !== kept.walletProviderId ||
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

  startProviderSignIn: async ([server, provider, platform], store) => {
    let url = "";
    const { error } = await reply(async () => {
      const base = normalizeServer(server);
      if (!base) throw new Refusal("Enter your server’s address.");
      url = await beginProviderSignIn(store, base, provider, platform);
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
      if (
        !started ||
        started.identity ||
        started.vault ||
        params.get("attempt") !== started.attempt
      )
        throw new Refusal("Sign-in did not return a session.");
      store.forget(KEPT.providerSignIn);
      await keepSession(
        store,
        storage,
        started.server,
        await exchangeProviderCode(store, params, started),
      );
      return true;
    }),

  startVaultSignIn: ([spaceId, item, edit, platform], store) =>
    startIdentitySignIn(store, platform, { vault: { spaceId, item, edit } }),

  startAccountIdentitySignIn: ([platform], store) =>
    supportsIdentitySignIn(platform)
      ? startIdentitySignIn(store, platform, {})
      : { url: "", error: IDENTITY_SIGN_IN_UNAVAILABLE },

  startAccountSettingsSignIn: ([platform], store) =>
    supportsIdentitySignIn(platform)
      ? startIdentitySignIn(store, platform, { returnToAccount: true })
      : { url: "", error: IDENTITY_SIGN_IN_UNAVAILABLE },

  startAccountSignInLink: ([platform, provider], store) =>
    supportsIdentitySignIn(platform)
      ? startIdentitySignIn(store, platform, { linking: true, linkProvider: provider || undefined })
      : { url: "", error: IDENTITY_SIGN_IN_UNAVAILABLE },

  startRoutineWebhookSignIn: async ([platform, target], store) => {
    if (!supportsIdentitySignIn(platform)) return { url: "", error: IDENTITY_SIGN_IN_UNAVAILABLE };
    const webhook = webhookDestination.safeParse(target);
    if (!webhook.success) return { url: "", error: "Open the chat and try again." };
    const pending = trackWebhookSignIn(webhook.data);
    try {
      return await startIdentitySignIn(store, platform, {
        webhook: webhook.data,
        signal: pending.signal,
      });
    } finally {
      pending.finish();
    }
  },

  cancelRoutineWebhookSignIn: ([target], store) => {
    const parsed = webhookDestination.safeParse(target);
    if (parsed.success) {
      const key = JSON.stringify(parsed.data);
      for (const controller of pendingWebhookSignIns.get(key) ?? []) controller.abort();
      if (JSON.stringify(startedSignIn(store)?.webhook) === key) store.forget(KEPT.providerSignIn);
    }
    return { error: "" };
  },

  finishVaultSignIn: async ([location], store) => {
    const none = {
      spaceId: "",
      item: "",
      edit: false,
      proof: "",
      accountLink: false,
      returnToAccount: false,
      webhook: NO_WEBHOOK_DESTINATION,
    };
    let continued = none;
    let previous: { base: string; token: string } | undefined;
    let pending: ReturnType<typeof trackWebhookSignIn> | undefined;
    const { error } = await reply(async () => {
      const params = parsedUrl(location, "app:/")?.searchParams ?? new URLSearchParams();
      const started = startedSignIn(store);
      const identity = started?.identity ?? started?.vault;
      if (!started || !identity || params.get("attempt") !== started.attempt) return;
      if (started.returnToAccount && serverBase(store) === started.server)
        continued = { ...none, returnToAccount: true };
      pending = started.webhook && trackWebhookSignIn(started.webhook);
      const token = store.get(KEPT.token);
      if (
        !token ||
        identity.tokenHash !== (await signInHash(token)) ||
        startedSignIn(store)?.attempt !== started.attempt ||
        !sameSession(store, started.server, token)
      ) {
        throw new Refusal("This confirmation has expired. Try again.");
      }
      const { accountId } = identity;
      previous = { base: started.server, token };
      if (started.vault) {
        const { spaceId, item, edit } = started.vault;
        continued = { ...none, spaceId, item, edit };
      }
      if (started.webhook) continued = { ...continued, webhook: started.webhook };
      store.forget(KEPT.providerSignIn);
      if (started.linking) {
        continued = { ...none, accountLink: true };
        const failure = params.get("error");
        if (failure) throw new Refusal(SIGN_IN_ERRORS[failure] ?? "Could not link this sign-in.");
        const { body } = await auth<AccountSecurity>(
          store,
          "account-security",
          { method: "GET" },
          { base: started.server, token },
        );
        if (!sameSession(store, started.server, token)) {
          continued = none;
          return;
        }
        const linked = started.linkProvider
          ? body.linkedProviderIds?.includes(started.linkProvider)
          : body.ssoLinked;
        if (!linked) throw new Refusal("Could not link this sign-in. Try again.");
        return;
      }
      const fresh = await exchangeProviderCode(store, params, started);
      const request = { base: started.server, token: fresh, space: null };
      try {
        const [me, security, proof] = await Promise.all([
          rpc(store, "me", {}, request),
          auth<AccountSecurity>(store, "account-security", { method: "GET" }, request),
          signInHash(fresh),
        ]);
        if (
          me.userId !== accountId ||
          !security.body.freshOidcAuth ||
          !sameSession(store, started.server, token)
        ) {
          throw new Refusal("Could not confirm your identity. Try again.");
        }
        pending?.signal.throwIfAborted();
        // This is the same account. Its Space, drafts and local files still belong to it.
        renewAvatarPhotoSession(started.server, token, fresh);
        store.set(KEPT.token, fresh);
        store.set(KEPT.profile, JSON.stringify(profileOf(me)));
        continued = { ...continued, proof };
      } catch (error) {
        rethrowBake(error);
        if (store.get(KEPT.token) !== fresh) {
          await bestEffort(
            "discard unused Exact identity confirmation",
            auth(store, "sign-out", { method: "POST", body: {} }, request),
          );
        }
        throw error;
      }
    }).finally(() => pending?.finish());
    if (pending?.signal.aborted) return { ...none, error: "" };
    if (error && previous && !sameSession(store, previous.base, previous.token))
      return {
        ...none,
        returnToAccount: continued.returnToAccount && serverBase(store) === previous.base,
        error,
      };
    return { ...continued, error };
  },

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

  signIn: ([server, email, password, hosted], store, storage, native) =>
    entered(async () => {
      const base = normalizeServer(server);
      if (!base) throw new Refusal("Enter your server’s address.");
      if (hosted && localStatus(native).server !== base)
        throw new Refusal("Start the local server first.");
      const started = await startSession(
        store,
        storage,
        base,
        "sign-in/email",
        {
          email: email.trim(),
          password,
        },
        undefined,
        hosted,
      );
      if (hosted && localStatus(native).server !== base) {
        await forgetSession(store, storage);
        throw new Refusal("The local server stopped.");
      }
      return started;
    }),

  reviewPairing: async ([link]) => {
    let server = "";
    const { error } = await reply(async () => {
      server = pairingTarget(link).server;
    });
    return { server, error };
  },

  pairPhone: ([link, confirmed], store, storage) =>
    entered(async () => {
      const { server, code } = pairingTarget(link);
      if (server !== confirmed || store.get(KEPT.token))
        throw new Refusal("Review the server again.");
      const response = await serverRequest(
        store,
        "/api/auth/phone-pairing/exchange",
        {
          method: "POST",
          body: { code, deviceName: "Rakazo for iOS" },
          redirect: "error",
          credentials: "omit",
        },
        { base: server, token: null, space: null },
      );
      // A server can echo the pairing secret in an error. Never surface its response body.
      if (
        !response.ok ||
        response.redirected ||
        (response.url && new URL(response.url).origin !== server)
      )
        throw new Refusal("Couldn't pair. Create a new link on your computer.");
      if (store.get(KEPT.token)) throw new Refusal("The session changed. Sign in again.");
      await keepSession(
        store,
        storage,
        server,
        issuedToken({ headers: response.headers, body: {} }),
      );
      return true;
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
