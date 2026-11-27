import type { AuthCapabilities } from "@rakazo/contracts";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import {
  auth,
  isUnauthorized,
  KEPT,
  normalizeServer,
  Refusal,
  reply,
  rpc,
  serverBase,
} from "../api/client.ts";
import { forgetApps } from "../apps/apps.ts";
import { forgetInbox } from "../inbox/inbox.ts";
import { forgetPictures } from "../thread/attachments.ts";
import { forgetThreads } from "../thread/thread-store.ts";

type Session = Result<"session">;
type Profile = Pick<Session, "name" | "email">;

function signedOut(store: Store): Session {
  return { signedIn: false, server: serverBase(store), name: "", email: "" };
}

function keptProfile(store: Store): Profile {
  try {
    const kept = JSON.parse(store.get(KEPT.profile) ?? "{}") as Partial<Profile>;
    return { name: String(kept.name ?? ""), email: String(kept.email ?? "") };
  } catch {
    return { name: "", email: "" };
  }
}

function forgetSession(store: Store): void {
  store.forget(KEPT.token);
  store.forget(KEPT.profile);
  store.forget(KEPT.space);
  forgetInbox();
  forgetApps();
  forgetThreads();
}

type SignInBody = { token?: string | null };

async function signInWith(
  store: Store,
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
  forgetSession(store);
  store.set(KEPT.server, base);
  store.set(KEPT.token, token);
}

export const sessionSources: Pick<
  Sources,
  "session" | "signInOptions" | "signIn" | "signInDemo" | "signOut"
> = {
  // A kept token is trusted until the server refuses it, so the app opens signed in while offline.
  session: async (_args, store) => {
    if (!store.get(KEPT.token)) return signedOut(store);
    try {
      const me = await rpc(store, "me", {}, { space: null });
      store.set(KEPT.profile, JSON.stringify({ name: me.name, email: me.email }));
      return { signedIn: true, server: serverBase(store), name: me.name, email: me.email };
    } catch (error) {
      if (!isUnauthorized(error))
        return { signedIn: true, server: serverBase(store), ...keptProfile(store) };
      forgetSession(store);
      return signedOut(store);
    }
  },

  signInOptions: async ([server], store) => {
    const base = normalizeServer(server);
    if (!base) return { reachable: false, demo: false };
    try {
      const { body } = await auth<AuthCapabilities>(
        store,
        "capabilities",
        { method: "GET" },
        { base, token: null },
      );
      return { reachable: true, demo: body.demoAccount != null };
    } catch {
      return { reachable: false, demo: false };
    }
  },

  signIn: ([server, email, password], store) =>
    reply(async () => {
      const base = normalizeServer(server);
      if (!base) throw new Refusal("Enter your server’s address.");
      await signInWith(store, base, email.trim(), password);
    }),

  signInDemo: ([server], store) =>
    reply(async () => {
      const base = normalizeServer(server);
      const { body } = await auth<AuthCapabilities>(
        store,
        "capabilities",
        { method: "GET" },
        { base, token: null },
      );
      if (!body.demoAccount) throw new Refusal("This server has no demo account.");
      await signInWith(store, base, body.demoAccount.email, body.demoAccount.password);
    }),

  signOut: (_args, store, storage) =>
    reply(async () => {
      await forgetPictures(storage);
      try {
        await auth(store, "sign-out", { method: "POST", body: {} });
      } catch {
        // Signing out on this device does not wait for a server that cannot be reached.
      }
      forgetSession(store);
    }),
};
