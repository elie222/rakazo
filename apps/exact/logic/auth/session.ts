import type { AuthCapabilities } from "@rakazo/contracts";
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
import { forgetInbox } from "../inbox/inbox.ts";
import { forgetPictures } from "../thread/attachments.ts";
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

/** Keeps who is signed in, and whether they show the model picker in chat, for the next launch. */
function keepProfile(store: Store, me: Me): Profile {
  const profile = {
    name: me.name,
    email: me.email,
    modelPicker: me.chatPreferences?.composerModelPicker === true,
  };
  store.set(KEPT.profile, JSON.stringify(profile));
  return profile;
}

/** Who is signed in, as the server knows them, kept for a launch that cannot reach it. */
export async function readProfile(store: Store): Promise<Profile & { userId: string }> {
  const me = await rpc(store, "me", {}, { space: null });
  return { ...keepProfile(store, me), userId: me.userId };
}

async function forgetSession(store: Store, storage: Storage): Promise<void> {
  store.forget(KEPT.token);
  store.forget(KEPT.profile);
  store.forget(KEPT.space);
  forgetInbox();
  forgetThreads();
  await forgetPictures(storage);
}

function reportAuthFailure(message: string, error: unknown): void {
  rethrowBake(error);
  console.warn(message, error instanceof ApiError ? error.status : "Unexpected error");
}

type SignInBody = { token?: string | null };

async function signInWith(
  store: Store,
  storage: Storage,
  base: string,
  email: string,
  password: string,
): Promise<void> {
  const { body, headers } = await auth<SignInBody>(
    store,
    "sign-in/email",
    { method: "POST", body: { email, password } },
    { base, token: null },
  );
  const header = headers.get("set-auth-token");
  const token = header ? decodeURIComponent(header) : body.token;
  if (!token) throw new Refusal("The server did not start a session.");
  await forgetSession(store, storage);
  store.set(KEPT.server, base);
  store.set(KEPT.token, token);
}

export const sessionSources: Pick<
  Sources,
  "session" | "checkSession" | "signInOptions" | "signIn" | "signInDemo" | "signOut"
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
      const now = keepProfile(store, me);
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
    try {
      const base = normalizeServer(server);
      if (!base) return { demo: false };
      const { body } = await auth<AuthCapabilities>(
        store,
        "capabilities",
        { method: "GET" },
        { base, token: null },
      );
      return { demo: body.demoAccount != null };
    } catch (error) {
      if (!(error instanceof Refusal)) reportAuthFailure("Sign-in options unavailable.", error);
      return { demo: false };
    }
  },

  signIn: ([server, email, password], store, storage) =>
    reply(async () => {
      const base = normalizeServer(server);
      if (!base) throw new Refusal("Enter your server’s address.");
      await signInWith(store, storage, base, email.trim(), password);
    }),

  signInDemo: ([server], store, storage) =>
    reply(async () => {
      const base = normalizeServer(server);
      if (!base) throw new Refusal("Enter your server’s address.");
      const { body } = await auth<AuthCapabilities>(
        store,
        "capabilities",
        { method: "GET" },
        { base, token: null },
      );
      if (!body.demoAccount) throw new Refusal("This server has no demo account.");
      await signInWith(store, storage, base, body.demoAccount.email, body.demoAccount.password);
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
