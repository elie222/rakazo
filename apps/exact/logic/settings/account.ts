import type { AccountSecurity } from "@rakazo/contracts";
import { identityConfirmationProviders } from "@rakazo/contracts/auth";
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "@rakazo/core/password-policy";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Result, Sources } from "../../app.contract.d.ts";
import {
  ApiError,
  auth,
  decodedValue,
  KEPT,
  Refusal,
  reply,
  rethrowBake,
  rpc,
  serverBase,
  serverRequest,
} from "../api/client.ts";
import { capabilities, forgetSession } from "../auth/session.ts";
import { withUploadFile } from "../thread/attachments.ts";
import { callRecordIdsForOwner, removeCallRecord } from "../thread/call-records.ts";
import { withCallLifecycle } from "../thread/voice-call.ts";

const NO_SECURITY: Result<"accountSecurity"> = {
  loaded: false,
  password: false,
  deleteWith: "",
  deleteSignIn: false,
  ssoLinkName: "",
  providerLinksAvailable: false,
  excludedLinkProviders: [],
};

// Servers from before account security had only password accounts.
const LEGACY_SECURITY: AccountSecurity = {
  hasPassword: true,
  passwordChangeEnabled: true,
  freshOidcAuth: false,
  ssoLinked: false,
  emailDeletion: false,
  sso: null,
};

const CREATED = new Intl.DateTimeFormat("en-US", { dateStyle: "medium" });

type PasskeyBody = { id?: unknown; name?: unknown; createdAt?: unknown } | null;

export async function readAccountSecurity(
  store: Parameters<typeof auth>[0],
  options?: Parameters<typeof auth>[3],
): Promise<AccountSecurity> {
  try {
    return (await auth<AccountSecurity>(store, "account-security", { method: "GET" }, options))
      .body;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return LEGACY_SECURITY;
    throw error;
  }
}

export function identityConfirmationMethods(security: AccountSecurity) {
  const password = security.hasPassword;
  return {
    password,
    emailCode: !password && security.emailDeletion,
    signIn: !password && identityConfirmationProviders(security).length > 0,
  };
}

/** How a deletion is confirmed: the password, a code sent by email, nothing after a fresh SSO sign-in, or "" when only another client can confirm it. */
function deleteWith(security: AccountSecurity): string {
  if (security.hasPassword) return "password";
  if (security.freshOidcAuth) return "fresh";
  return security.emailDeletion ? "code" : "";
}

function createdLabel(at: unknown): string {
  const date = typeof at === "string" ? new Date(at) : null;
  return date && !Number.isNaN(date.getTime()) ? CREATED.format(date) : "";
}

export const accountSources: Pick<
  Sources,
  | "submitFeedback"
  | "accountSecurity"
  | "accountDataPage"
  | "importAccountBackup"
  | "changePassword"
  | "passkeys"
  | "renamePasskey"
  | "deletePasskey"
  | "trustedSites"
  | "removeTrustedSite"
  | "mcpClients"
  | "disconnectMcpClient"
  | "requestDeletionCode"
  | "deleteAccount"
> = {
  submitFeedback: ([kind, description], store) =>
    reply(async () => {
      await rpc(
        store,
        "feedback/submit",
        { kind: kind === "bug" ? "bug" : "feedback", description },
        { space: null },
      );
    }),

  accountSecurity: async (_args, store) => {
    try {
      const security = await readAccountSecurity(store);
      return {
        loaded: true,
        password: security.hasPassword && security.passwordChangeEnabled !== false,
        deleteWith: deleteWith(security),
        deleteSignIn: identityConfirmationMethods(security).signIn,
        ssoLinkName: security.sso && !security.ssoLinked ? security.sso.name : "",
        providerLinksAvailable: security.linkedProviderIds !== undefined,
        excludedLinkProviders: ["oidc", ...(security.linkedProviderIds ?? [])],
      };
    } catch (error) {
      rethrowBake(error);
      return NO_SECURITY;
    }
  },

  accountDataPage: async ([importing], store) => {
    let url = "";
    const { error } = await reply(async () => {
      const pages = await rpc(store, "export/accountPage", undefined, { space: null });
      const target = importing ? pages.importUrl : pages.url;
      if (!target) throw new Refusal("Account import is unavailable on this server.");
      url = target;
    });
    return { url, error };
  },

  importAccountBackup: ([file], store, storage) =>
    reply(async () => {
      const base = serverBase(store);
      const token = store.get(KEPT.token);
      const current = () => token === store.get(KEPT.token) && base === serverBase(store);
      if (!token) throw new Refusal("Sign in to import a backup.");
      await withUploadFile(
        storage,
        "zip",
        (staged) => storage.fs.copyFile(file, staged),
        async (staged) => {
          if (!current()) throw new Refusal("The account changed. Choose the backup again.");
          const response = await serverRequest(
            store,
            "/api/account/import",
            { method: "POST", exactBodyFrom: staged, redirect: "error" },
            {
              base,
              token,
              space: null,
              timeout: 300_000,
              headers: { "content-type": "application/zip" },
            },
          );
          if (!response.ok) {
            const json = response.headers.get("content-type")?.startsWith("application/json")
              ? ((await response.json()) as { error?: unknown })
              : null;
            throw new Refusal(
              typeof json?.error === "string" && json.error
                ? json.error
                : "Could not import the backup.",
            );
          }
        },
      );
    }),

  changePassword: ([currentPassword, newPassword, confirmation], store) =>
    reply(async () => {
      if (newPassword !== confirmation) throw new Refusal("Passwords do not match");
      if (newPassword.length < MIN_PASSWORD_LENGTH || newPassword.length > MAX_PASSWORD_LENGTH)
        throw new Refusal(`Use ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters.`);
      const token = store.get(KEPT.token);
      const answer = await auth<{ token?: string | null }>(store, "change-password", {
        method: "POST",
        body: { currentPassword, newPassword, revokeOtherSessions: true },
      });
      // Revoking the other sessions revokes this one too, so the replacement the server issued is kept.
      const header = answer.headers.get("set-auth-token");
      const next = (header ? decodedValue(header) : "") || answer.body.token;
      // A replacement header that cannot be read means the kept token may already be revoked.
      // Refuse rather than report success on a session the server has ended.
      if (!next && header) throw new Refusal("The server did not start a session.");
      if (next && store.get(KEPT.token) === token) store.set(KEPT.token, next);
    }),

  // Exact cannot register a passkey, so it shows only the ones the account already has.
  passkeys: async (_args, store) => {
    try {
      const { body } = await capabilities(store, serverBase(store));
      if (!body.passkeyRpId) return { items: [] };
      const list = await auth<unknown>(store, "passkey/list-user-passkeys", { method: "GET" });
      if (!Array.isArray(list.body)) return { items: [] };
      return {
        items: (list.body as PasskeyBody[]).flatMap((item) =>
          item && typeof item.id === "string"
            ? [
                {
                  id: item.id,
                  name: typeof item.name === "string" && item.name.trim() ? item.name : "Passkey",
                  created: createdLabel(item.createdAt),
                },
              ]
            : [],
        ),
      };
    } catch (error) {
      rethrowBake(error);
      return { items: [] };
    }
  },

  renamePasskey: ([id, name], store) =>
    reply(async () => {
      const next = name.trim();
      if (!next) throw new Refusal("Enter a name.");
      await auth(store, "passkey/update-passkey", { method: "POST", body: { id, name: next } });
    }),

  deletePasskey: ([id], store) =>
    reply(async () => {
      await auth(store, "passkey/delete-passkey", { method: "POST", body: { id } });
    }),

  trustedSites: async (_args, store) => {
    try {
      return { sites: await rpc(store, "trustedLinkSites/list", {}, { space: null }) };
    } catch (error) {
      rethrowBake(error);
      return { sites: [] };
    }
  },

  removeTrustedSite: ([site], store) =>
    reply(async () => {
      await rpc(store, "trustedLinkSites/remove", { site }, { space: null });
    }),

  mcpClients: async (_args, store) => {
    try {
      const clients = await rpc(store, "mcpClients/list", undefined, { space: null });
      return { items: clients.map(({ id, label }) => ({ key: id, title: label || "MCP client" })) };
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return { items: [] };
      throw error;
    }
  },

  disconnectMcpClient: ([id], store) =>
    reply(async () => {
      await rpc(store, "mcpClients/disconnect", { id }, { space: null });
    }),

  requestDeletionCode: (_args, store) =>
    reply(async () => {
      await auth(store, "request-account-deletion", { method: "POST", body: {} });
    }),

  deleteAccount: ([password, code], store, storage) =>
    reply(async () => {
      const token = store.get(KEPT.token);
      if (!token) throw new Refusal("The session changed. Confirm deletion again.");
      const base = serverBase(store);
      const security = await readAccountSecurity(store, { base, token });
      const proof = security.hasPassword
        ? { password }
        : code.trim()
          ? { token: code.trim() }
          : security.freshOidcAuth
            ? {}
            : null;
      if (!proof || (security.hasPassword && !password))
        throw new Refusal(
          security.hasPassword ? "Enter your password." : "Enter the deletion code.",
        );
      const { userId } = await rpc(store, "me", {}, { base, token, space: null });
      if (store.get(KEPT.token) !== token || serverBase(store) !== base)
        throw new Refusal("The session changed. Confirm deletion again.");
      await auth(store, "delete-user", { method: "POST", body: proof }, { base, token });
      await bestEffort(
        "clear the deleted Exact account's voice calls",
        withCallLifecycle(store, async () => {
          const ids = await callRecordIdsForOwner(storage, base, userId);
          await Promise.all(
            ids.map((id) =>
              bestEffort("remove a deleted Exact account's call", removeCallRecord(storage, id)),
            ),
          );
        }),
      );
      if (store.get(KEPT.token) === token && serverBase(store) === base)
        await forgetSession(store, storage);
    }),
};
