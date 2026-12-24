import type { Item, ItemOverview, Website } from "@1password/sdk";
import { authenticatorKey, itemHttpsSites, ProviderCatalogItem } from "@rakazo/contracts";
import { deadlineSignal, withAbort } from "@rakazo/core";
import type { VaultProvider } from "../../../credential-providers/vault-provider.js";
import { CredentialProviderError } from "../../../credential-providers/vault-provider.js";
import { totpCode, totpCodeEnd } from "../../../secrets/vault/totp.js";

// The service account supplies its own sign-in address. Check it before the SDK makes a request.
function checkToken(token: string) {
  const invalid = new CredentialProviderError("invalid");
  if (!/^ops_[A-Za-z0-9+/]+={0,2}$/.test(token)) throw invalid;
  const payload = token.slice(4);
  const bytes = Buffer.from(payload, "base64");
  const canonical = bytes.toString("base64");
  if (canonical !== payload && canonical.replace(/=+$/, "") !== payload) throw invalid;
  let address: unknown;
  try {
    address = JSON.parse(bytes.toString("utf8"))?.signInAddress;
  } catch {
    throw invalid;
  }
  if (
    typeof address !== "string" ||
    !/^(?:https:\/\/)?(?:[a-z0-9-]+\.)?(?:ent\.)?1password\.(com|ca|eu)\/?$/i.test(address)
  )
    throw invalid;
}

async function client(token: string) {
  const { createClient } = await import("@1password/sdk");
  return createClient({ auth: token, integrationName: "Rakazo", integrationVersion: "1.0.0" });
}

type Login = Pick<
  Item,
  "id" | "vaultId" | "title" | "category" | "websites" | "updatedAt" | "fields"
>;
type Overview = Pick<ItemOverview, Exclude<keyof Login, "fields"> | "state">;

function sites(websites: Website[]) {
  return itemHttpsSites(
    websites
      .filter(
        ({ autofillBehavior, url }) =>
          /^https:\/\//i.test(url) &&
          (autofillBehavior === "AnywhereOnWebsite" || autofillBehavior === "ExactDomain"),
      )
      .map(({ url }) => url),
  );
}

function loginFields(item: Login) {
  // A custom field in another section must never impersonate a built-in login field.
  const builtin = (id: string) => item.fields.find((field) => !field.sectionId && field.id === id);
  const username = builtin("username");
  const password = builtin("password");
  const fields = [];
  if (username?.value && (username.fieldType === "Text" || username.fieldType === "Email"))
    fields.push({ label: "username", hidden: false, value: username.value });
  if (password?.value && password.fieldType === "Concealed")
    fields.push({ label: "password", hidden: true, value: password.value });
  return fields;
}

function codeKey(item: Login) {
  const keys = item.fields.filter((field) => field.fieldType === "Totp");
  return keys.length === 1 ? authenticatorKey(keys[0]!.value) : undefined;
}

function active(login: Overview, vaultId: string) {
  return login.vaultId === vaultId && login.category === "Login" && login.state === "active";
}

// Keep the full client across awaits. The SDK releases it when the wrapper is collected,
// even if its items object is still in use.
type VaultClient = {
  vaults: { list(params: { decryptDetails: boolean }): Promise<{ id: string; title: string }[]> };
  items: {
    list(vaultId: string): Promise<Overview[]>;
    getAll(vaultId: string, ids: string[]): Promise<{ individualResponses: { content?: Login }[] }>;
    get(vaultId: string, itemId: string): Promise<Login>;
  };
};

async function listLogins(
  api: VaultClient,
  vaultId: string,
  previous: ProviderCatalogItem[],
  signal: AbortSignal,
) {
  const items: ProviderCatalogItem[] = [];
  const changed: string[] = [];
  // Overviews omit field names and TOTP availability. Inspect only new or changed logins.
  const known = new Map(previous.map((item) => [item.id, item]));
  for (const login of await api.items.list(vaultId)) {
    if (!active(login, vaultId)) continue;
    const urls = sites(login.websites);
    if (!urls.length) continue;
    const saved = known.get(login.id);
    if (saved && saved.revision === login.updatedAt.getTime())
      items.push({ ...saved, urls: urls.slice(0, 20), title: login.title.slice(0, 200) });
    else changed.push(login.id);
  }
  if (items.length + changed.length > 500) throw new CredentialProviderError("too_many_items");
  for (let offset = 0; offset < changed.length; offset += 50) {
    signal.throwIfAborted();
    const ids = changed.slice(offset, offset + 50);
    const { individualResponses } = await api.items.getAll(vaultId, ids);
    if (individualResponses.length !== ids.length) throw new CredentialProviderError("invalid");
    for (const { content: item } of individualResponses) {
      if (!item || item.vaultId !== vaultId || !ids.includes(item.id))
        throw new CredentialProviderError("invalid");
      const urls = sites(item.websites);
      const fields = loginFields(item).map(({ label, hidden }) => ({ label, hidden }));
      if (item.category !== "Login" || !urls.length || !fields.length) continue;
      items.push(
        ProviderCatalogItem.parse({
          id: item.id,
          title: item.title.slice(0, 200),
          urls: urls.slice(0, 20),
          fields,
          revision: item.updatedAt.getTime(),
          ...(codeKey(item) && { code: true }),
        }),
      );
    }
  }
  return items;
}

async function readLogin(
  api: VaultClient,
  vaultId: string,
  { itemId, origin, kind }: Parameters<VaultProvider["read"]>[1],
  signal: AbortSignal,
) {
  // Only the overview carries archive state. Recheck the site on the item that supplies the value.
  const listed = (await api.items.list(vaultId)).find((item) => item.id === itemId);
  if (!listed || !active(listed, vaultId) || !sites(listed.websites).includes(origin))
    throw new CredentialProviderError("refused");
  signal.throwIfAborted();
  const item = await api.items.get(vaultId, itemId);
  if (
    item.id !== itemId ||
    item.vaultId !== vaultId ||
    item.category !== "Login" ||
    !sites(item.websites).includes(origin)
  )
    throw new CredentialProviderError("refused");
  if (kind === "fill") return { fields: loginFields(item) };
  const key = codeKey(item);
  if (!key) throw new CredentialProviderError("refused");
  const now = Date.now();
  return { code: totpCode(key, now), validUntil: totpCodeEnd(key, now) };
}

export function onePasswordProvider(
  open: (token: string) => Promise<VaultClient> = client,
): VaultProvider {
  async function useClient<T>(
    token: string,
    action: (api: VaultClient, signal: AbortSignal) => Promise<T>,
    parent?: AbortSignal,
    timeoutMs = 10_000,
  ) {
    const signal = deadlineSignal(timeoutMs, parent);
    try {
      signal.throwIfAborted();
      checkToken(token);
      const api = await withAbort(open(token), signal);
      return await withAbort(action(api, signal), signal);
    } catch (error) {
      parent?.throwIfAborted();
      // SDK and parser errors can quote the token or item contents.
      throw error instanceof CredentialProviderError
        ? error
        : new CredentialProviderError("unavailable");
    }
  }

  return {
    id: "1password",
    label: "1Password",
    connect: (token) =>
      useClient(token, async (api) => {
        const vaults = await api.vaults.list({ decryptDetails: true });
        if (vaults.length !== 1) throw new CredentialProviderError("refused");
        const { id, title } = vaults[0]!;
        return { id, title };
      }),
    catalog: ({ token, vaultId }, previous, signal) =>
      useClient(
        token,
        (api, deadline) => listLogins(api, vaultId, previous, deadline),
        signal,
        25_000, // A full catalog can take ten batches within the 30s lease.
      ),
    read: ({ token, vaultId }, request, signal) =>
      useClient(token, (api, deadline) => readLogin(api, vaultId, request, deadline), signal),
  };
}
