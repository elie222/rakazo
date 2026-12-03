import type {
  AuthCapabilities,
  SignupAttribution,
  SIGNUP_SURFACE_HEADER as SignupSurfaceHeader,
} from "@rakazo/contracts";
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
import { forgetArtifacts } from "../artifacts/artifacts.ts";
import { forgetInbox } from "../inbox/inbox.ts";
import { forgetPictures } from "../thread/attachments.ts";
import { forgetDrafts } from "../thread/drafts.ts";
import { forgetThreads } from "../thread/thread-store.ts";

type Session = Result<"session">;
type Profile = Pick<Session, "name" | "email" | "modelPicker">;
type Me = {
  name: string;
  email: string;
  chatPreferences?: { composerModelPicker: boolean | null };
};

const NO_PROFILE: Profile = { name: "", email: "", modelPicker: false };

function signedOut(store: Store): Session {
  return { signedIn: false, server: serverBase(store), ...NO_PROFILE };
}

function keptProfile(store: Store): Profile {
  try {
    const kept = JSON.parse(store.get(KEPT.profile) ?? "{}") as Partial<Profile>;
    return {
      name: String(kept.name ?? ""),
      email: String(kept.email ?? ""),
      modelPicker: kept.modelPicker === true,
    };
  } catch {
    return NO_PROFILE;
  }
}

/** Who is signed in, and whether they show the model picker in chat, as kept for the next launch. */
export function profileOf(me: Me): Profile {
  return {
    name: me.name,
    email: me.email,
    modelPicker: me.chatPreferences?.composerModelPicker === true,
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

export async function forgetSession(store: Store, storage: Storage): Promise<void> {
  store.forget(KEPT.token);
  store.forget(KEPT.profile);
  store.forget(KEPT.space);
  store.forget(KEPT.chats);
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
  route: "sign-in/email" | "sign-up/email",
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
  const header = answer.headers.get("set-auth-token");
  const token = header ? decodeURIComponent(header) : answer.body.token;
  if (!token) throw new Refusal("The server did not start a session.");
  await forgetSession(store, storage);
  store.set(KEPT.server, base);
  store.set(KEPT.token, token);
  return true;
}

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
    const kept = keptProfile(store);
    try {
      const me = await rpc(store, "me", {}, { space: null, token });
      // An answer about a session that has since been replaced says nothing about the new one.
      if (store.get(KEPT.token) !== token) return { changed: false };
      const now = profileOf(me);
      store.set(KEPT.profile, JSON.stringify(now));
      return {
        changed:
          now.name !== kept.name ||
          now.email !== kept.email ||
          now.modelPicker !== kept.modelPicker,
      };
    } catch (error) {
      rethrowBake(error);
      if (!isUnauthorized(error)) {
        reportAuthFailure("Could not check the saved session.", error);
        return { changed: false };
      }
      // A refusal of a session that has since been replaced says nothing about the new one.
      if (store.get(KEPT.token) !== token) return { changed: false };
      await forgetSession(store, storage);
      return { changed: true };
    }
  },

  signInOptions: async ([server], store) => {
    const none = { demo: false, signUp: false, reset: false };
    try {
      const { body } = await capabilities(store, server);
      return {
        demo: body.demoAccount != null,
        signUp: body.passwordAuth && body.registrationOpen !== false,
        reset: body.passwordAuth && body.passwordReset && body.resetUrl != null,
      };
    } catch (error) {
      if (!(error instanceof Refusal)) reportAuthFailure("Sign-in options unavailable.", error);
      return none;
    }
  },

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
      try {
        await auth(store, "sign-out", { method: "POST", body: {} });
      } catch (error) {
        reportAuthFailure("Server sign-out failed.", error);
      }
      await forgetSession(store, storage);
    }),
};
