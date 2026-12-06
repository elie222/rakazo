import type { AccountSecurity, VaultKind, VaultPolicy, VaultRevealed } from "@rakazo/contracts";
import { identityConfirmationProviders } from "@rakazo/contracts/auth";
import { VaultPolicy as Policies } from "@rakazo/contracts/bot-secrets";
import { VAULT_KINDS, vaultKind } from "@rakazo/contracts/vault-items";
import {
  siteHost,
  vaultAccessControls,
  vaultBotChoices,
  vaultBotsChoosable,
  vaultSaveDrops,
} from "@rakazo/core/vault";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { ApiError, auth, KEPT, reply, rethrowBake, rpc, serverBase } from "../api/client.ts";
import { signInHash } from "../auth/session.ts";
import {
  blankDraft,
  itemDraft,
  itemFields,
  KIND_MANY,
  KIND_ONE,
  kindsPresent,
  OWN_VAULT_TEXT,
  POLICY_LABELS,
  readable,
  searchKey,
  subtitle,
} from "./vault-items.ts";
import { DROP_TEXT, vaultPut } from "./vault-save.ts";
import type { VaultTarget } from "./vault-target.ts";
import { vaultTarget } from "./vault-target.ts";

type Reveal = Result<"revealVaultItem">;

/** A read whose failure only leaves out what it adds. */
async function optional<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    rethrowBake(error);
    return null;
  }
}

/** Older servers only let a member manage their account item's bots one Space at a time. */
async function accountBots(store: Store, request: VaultTarget["request"]) {
  try {
    return await rpc(store, "vault/bots", {}, request);
  } catch (error) {
    rethrowBake(error);
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

/** Whether the Space keeps its own vault. Only a server from before Space overrides has no answer. */
async function ownVault(store: Store, request: VaultTarget["request"]): Promise<boolean> {
  try {
    return (await rpc(store, "spaceSettings/overrides", {}, request)).includes("credentials");
  } catch (error) {
    rethrowBake(error);
    if (error instanceof ApiError && error.status === 404) return false;
    throw error;
  }
}

/**
 * How the person confirms it's them: their password, or for an account without one a code
 * emailed now. "" when only a fresh sign-in would do.
 */
async function confirmMethod(
  store: Store,
  request: VaultTarget["request"],
  native: boolean,
): Promise<"password" | "code" | "sso" | "choice" | ""> {
  let security: AccountSecurity;
  try {
    security = (await auth<AccountSecurity>(store, "account-security", { method: "GET" }, request))
      .body;
  } catch (error) {
    rethrowBake(error);
    // A server from before passwordless accounts confirms with a password.
    if (error instanceof ApiError && error.status === 404) return "password";
    throw error;
  }
  if (security.hasPassword) return "password";
  if (native && identityConfirmationProviders(security).length)
    return security.emailDeletion ? "choice" : "sso";
  if (!security.emailDeletion) return "";
  await auth(store, "request-identity-code", { method: "POST", body: {} }, request);
  return "code";
}

function letterOf(origin: string, title: string): string {
  const host = URL.canParse(origin) ? new URL(origin).hostname : "";
  const parts = host.split(".").filter(Boolean);
  const name = parts.length > 1 ? parts[parts.length - 2] : (parts[0] ?? "");
  return (Array.from(name || title).find((char) => /[\p{L}\p{N}]/u.test(char)) ?? "").toUpperCase();
}

const NO_REVEAL = (draft: Reveal["draft"]): Reveal => ({
  fields: [],
  draft,
  confirm: false,
  method: "",
  error: "",
});

/** The prompt to confirm first, with how; a failure to ask is said in its place. */
async function confirmFirst(
  store: Store,
  blank: Reveal["draft"],
  request: VaultTarget["request"],
  native: boolean,
): Promise<Reveal> {
  try {
    const method = await confirmMethod(store, request, native);
    if (!method) return { ...NO_REVEAL(blank), error: "Sign in again, then show it." };
    return { ...NO_REVEAL(blank), confirm: true, method };
  } catch (error) {
    rethrowBake(error);
    return {
      ...NO_REVEAL(blank),
      error: error instanceof ApiError ? error.message : "Could not continue.",
    };
  }
}

/** A reveal's outcome: the item's lines with their values, or that the person must confirm first. */
async function revealed(store: Store, name: string, target: VaultTarget, native: boolean) {
  const { scope, request, list } = target;
  const saved = list.items.get(name);
  const item = saved && readable(saved);
  const blank = blankDraft("login", false);
  if (!item) return { ...NO_REVEAL(blank), error: "This item can't be shown." };
  try {
    const value: VaultRevealed = await rpc(store, "vault/reveal", { scope, name }, request);
    if (store.get(KEPT.token) !== request.token || serverBase(store) !== request.base)
      return { ...NO_REVEAL(blank), error: "This item can't be shown." };
    const kind = vaultKind(item.auth.type);
    return {
      fields: itemFields(item, list.ownVault, list.items, value),
      draft: kind === "login" || kind === "card" ? itemDraft(item, list.items, value) : blank,
      confirm: false,
      method: "",
      error: "",
    };
  } catch (error) {
    rethrowBake(error);
    if (error instanceof ApiError && error.code === "IDENTITY_CONFIRMATION_REQUIRED")
      return confirmFirst(store, blank, request, native);
    const message = error instanceof ApiError ? error.message : "Could not show the item.";
    return { ...NO_REVEAL(blank), error: message };
  }
}

function relativeTime(at: string): string {
  const seconds = (Date.parse(at) - Date.now()) / 1000;
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ["year", 31_536_000],
    ["month", 2_592_000],
    ["week", 604_800],
    ["day", 86_400],
    ["hour", 3_600],
    ["minute", 60],
  ];
  const format = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  for (const [unit, size] of units)
    if (Math.abs(seconds) >= size) return format.format(Math.round(seconds / size), unit);
  return "just now";
}

export const vaultSources: Pick<
  Sources,
  | "vault"
  | "vaultBots"
  | "vaultAccess"
  | "vaultActivity"
  | "revealVaultItem"
  | "confirmVaultItem"
  | "requestVaultIdentityCode"
  | "saveVaultItem"
  | "removeVaultItem"
> = {
  vault: async ([spaceId], store) => {
    const { scope, request, list } = vaultTarget(store, spaceId);
    const read = ++list.reads;
    const override = ownVault(store, request);
    const readItems = () =>
      rpc(
        store,
        "vault/list",
        scope === "account" ? { scope, everySpace: true } : { scope },
        request,
      );
    const [items, customized, emails] = await Promise.all([
      spaceId ? override.then((enabled) => (enabled ? readItems() : [])) : readItems(),
      override,
      optional(rpc(store, "bots/emailAddresses", {}, request)),
    ]);
    const own = !spaceId && customized;
    const visible = new Map(items.map((item) => [item.name, item]));
    if (read === list.reads) {
      list.items = visible;
      list.ownVault = own;
    }
    const kinds = kindsPresent(items);
    const choosable = vaultBotsChoosable(items);
    return {
      loaded: true,
      customized: Boolean(!spaceId || customized),
      items: items.map((item) => {
        const entry = readable(item);
        const kind = entry ? vaultKind(entry.auth.type) : undefined;
        const line = subtitle(item);
        return {
          name: item.name,
          title: item.title,
          subtitle: line,
          kind: kind ?? "",
          kindLabel: kind ? KIND_ONE[kind] : "",
          letter: kind === "login" ? letterOf(item.origin, item.title) : "",
          search: searchKey([item.title, line, item.origin, item.name].join("\n")),
          mono: kind === "variable",
          revealable: kind !== undefined && kind !== "contact",
          revealToEdit: kind === "login" || kind === "card",
          fields: itemFields(item, own, visible),
          draft: entry ? itemDraft(entry, visible) : blankDraft("login", choosable),
        };
      }),
      kinds: kinds.map((kind) => ({
        key: kind,
        label: KIND_MANY[kind],
        count: items.filter((item) => item.auth && vaultKind(item.auth.type) === kind).length,
      })),
      ownVault: own,
      emails: (emails?.addresses ?? []).map(({ botId, botName, address }) => ({
        botId,
        botName,
        address,
      })),
      blanks: VAULT_KINDS.map((kind) => blankDraft(kind, choosable)),
      newKinds: VAULT_KINDS.map((kind) => ({ key: kind, label: KIND_ONE[kind] })),
      contacts: items
        .filter((item) => item.auth?.type === "contact")
        .map((item) => ({ key: item.name, label: item.title })),
    };
  },

  // Read for each edit, so bots added or a vault changed since are what it offers. A chosen
  // archived bot is named so; when archived bots can't be read, no choice is offered.
  vaultBots: async ([spaceId, chosen], store) => {
    const { request, list } = vaultTarget(store, spaceId);
    const none = { loaded: true, choosable: false, bots: [], everySpace: false, note: "" };
    if (!vaultBotsChoosable([...list.items.values()])) return none;
    const [acrossSpaces, navigation] = spaceId
      ? ([null, null] as const)
      : await Promise.all([
          accountBots(store, request),
          optional(rpc(store, "spaces/list", {}, request)),
        ]);
    if (acrossSpaces) {
      const namedSpaces =
        (navigation?.spaces.length ?? new Set(acrossSpaces.map((bot) => bot.spaceId)).size) > 1;
      const choices = vaultBotChoices(
        acrossSpaces.filter((bot) => !bot.archived),
        acrossSpaces.filter((bot) => bot.archived),
        chosen,
        (name) => `${name} (archived)`,
      );
      return {
        ...none,
        everySpace: true,
        choosable: true,
        bots: choices.map((bot) => ({
          key: bot.id,
          label: namedSpaces ? `${bot.name} (${bot.spaceName})` : bot.name,
        })),
      };
    }
    const [bots, own, archived] = await Promise.all([
      rpc(store, "bots/list", {}, request),
      spaceId ? false : ownVault(store, request),
      chosen.length ? optional(rpc(store, "bots/listArchived", {}, request)) : [],
    ]);
    const note = own
      ? OWN_VAULT_TEXT
      : (navigation?.spaces.length ?? 1) > 1
        ? "This limits only this Space's bots. Your other Spaces choose for their own."
        : "";
    return {
      loaded: true,
      choosable: !own,
      bots: own
        ? []
        : vaultBotChoices(bots, archived ?? [], chosen, (name) => `${name} (archived)`).map(
            (bot) => ({ key: bot.id, label: bot.name }),
          ),
      everySpace: false,
      note,
    };
  },

  vaultAccess: async ([kind, policy, allBots, botIds, bots]) => {
    const known: VaultKind = VAULT_KINDS.find((candidate) => candidate === kind) ?? "login";
    const picked: VaultPolicy = Policies.safeParse(policy).data ?? "allow";
    const controls = vaultAccessControls({
      kind: known,
      policy: picked,
      access: bots.loaded && bots.choosable ? { allBots, botIds } : undefined,
      bots: bots.bots.map((bot) => ({ id: bot.key })),
      note: bots.note || undefined,
    });
    return {
      policies: controls.policies.map((key) => ({ key, label: POLICY_LABELS[key] })),
      picker: controls.picker,
      note: controls.note ?? "",
    };
  },

  vaultActivity: async ([spaceId, name], store) => {
    const { scope, request } = vaultTarget(store, spaceId);
    const uses = await rpc(store, "vault/activity", { scope, name }, request);
    return uses.map((use, index) => ({
      id: `${use.at}-${index}`,
      bot: use.botName,
      detail: [
        use.chat && use.chat.title !== use.botName ? use.chat.title : "",
        use.site ? siteHost(use.site) : "",
      ]
        .filter(Boolean)
        .join(", "),
      when: relativeTime(use.at),
    }));
  },

  revealVaultItem: async ([spaceId, name, native, proof], store) => {
    const target = vaultTarget(store, spaceId);
    if (proof && (!target.request.token || (await signInHash(target.request.token)) !== proof))
      return { ...NO_REVEAL(blankDraft("login", false)), error: "This confirmation has expired." };
    return revealed(store, name, target, native);
  },

  requestVaultIdentityCode: async ([spaceId], store) => {
    const target = vaultTarget(store, spaceId);
    const { error } = await reply(async () => {
      await auth(store, "request-identity-code", { method: "POST", body: {} }, target.request);
    });
    return {
      ...NO_REVEAL(blankDraft("login", false)),
      confirm: true,
      method: error ? "choice" : "code",
      error,
    };
  },

  // Confirms it's the person with their password or emailed code, then shows the item.
  // A refused entry keeps the prompt, with why, so the person can try again.
  confirmVaultItem: async ([spaceId, name, secret, method, native], store) => {
    const target = vaultTarget(store, spaceId);
    try {
      await auth(
        store,
        "confirm-identity",
        {
          method: "POST",
          body: method === "code" ? { code: secret.trim() } : { password: secret },
        },
        target.request,
      );
    } catch (error) {
      rethrowBake(error);
      const message = error instanceof ApiError ? error.message : "Could not continue.";
      return { ...NO_REVEAL(blankDraft("login", false)), confirm: true, method, error: message };
    }
    return revealed(store, name, target, native);
  },

  saveVaultItem: async ([spaceId, draft, choosable, everySpace], store) => {
    const target = vaultTarget(store, spaceId);
    let name = "";
    let notice = "";
    const { error } = await reply(async () => {
      const input = vaultPut(draft, choosable, everySpace, target);
      const saved = await rpc(store, "vault/put", input, target.request);
      name = saved.name;
      // An older server drops what it doesn't know silently, but the item is saved, so say what.
      notice = vaultSaveDrops(input, saved)
        .map((drop) => DROP_TEXT[drop])
        .join(" ");
    });
    return { error, name, notice };
  },

  removeVaultItem: ([spaceId, name], store) =>
    reply(async () => {
      const { scope, request } = vaultTarget(store, spaceId);
      await rpc(store, "vault/remove", { scope, name }, request);
    }),
};
