import type { AccountSecurity, VaultKind, VaultPolicy, VaultRevealed } from "@rakazo/contracts";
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
import { ApiError, auth, reply, rethrowBake, rpc } from "../api/client.ts";
import {
  blankDraft,
  itemDraft,
  itemFields,
  KIND_MANY,
  KIND_ONE,
  kindsPresent,
  lastList,
  listed,
  OWN_VAULT_TEXT,
  POLICY_LABELS,
  readable,
  SCOPE,
  searchKey,
  subtitle,
} from "./vault-items.ts";
import { DROP_TEXT, vaultPut } from "./vault-save.ts";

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

/** Whether the Space keeps its own vault. Only a server from before Space overrides has no answer. */
async function ownVault(store: Store): Promise<boolean> {
  try {
    return (await rpc(store, "spaceSettings/overrides", {})).includes("credentials");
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
async function confirmMethod(store: Store): Promise<"password" | "code" | ""> {
  let security: AccountSecurity;
  try {
    security = (await auth<AccountSecurity>(store, "account-security", { method: "GET" })).body;
  } catch (error) {
    rethrowBake(error);
    // A server from before passwordless accounts confirms with a password.
    if (error instanceof ApiError && error.status === 404) return "password";
    throw error;
  }
  if (security.hasPassword) return "password";
  if (!security.emailDeletion) return "";
  await auth(store, "request-identity-code", { method: "POST", body: {} });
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
async function confirmFirst(store: Store, blank: Reveal["draft"]): Promise<Reveal> {
  try {
    const method = await confirmMethod(store);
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
async function revealed(store: Store, name: string, work: () => Promise<VaultRevealed>) {
  const saved = listed.get(name);
  const item = saved && readable(saved);
  const blank = blankDraft("login", false);
  if (!item) return { ...NO_REVEAL(blank), error: "This item can't be shown." };
  try {
    const value = await work();
    const kind = vaultKind(item.auth.type);
    return {
      fields: itemFields(item, lastList.ownVault, value),
      draft: kind === "login" || kind === "card" ? itemDraft(item, value) : blank,
      confirm: false,
      method: "",
      error: "",
    };
  } catch (error) {
    rethrowBake(error);
    if (error instanceof ApiError && error.code === "IDENTITY_CONFIRMATION_REQUIRED")
      return confirmFirst(store, blank);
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
  | "saveVaultItem"
  | "removeVaultItem"
> = {
  vault: async (_args, store) => {
    const read = ++lastList.reads;
    const [items, own, emails] = await Promise.all([
      rpc(store, "vault/list", { scope: SCOPE }),
      ownVault(store),
      optional(rpc(store, "bots/emailAddresses", {})),
    ]);
    // A read that finishes after a newer one, or after another sign-in, leaves the newer one's items.
    if (read === lastList.reads) {
      listed.clear();
      for (const item of items) listed.set(item.name, item);
      lastList.ownVault = own;
    }
    const kinds = kindsPresent(items);
    const choosable = vaultBotsChoosable(items);
    return {
      loaded: true,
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
          fields: itemFields(item, own),
          draft: entry ? itemDraft(entry) : blankDraft("login", choosable),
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
  vaultBots: async ([chosen], store) => {
    const none = { loaded: true, choosable: false, bots: [], ownVault: false, note: "" };
    if (!vaultBotsChoosable([...listed.values()])) return none;
    const [bots, navigation, own, archived] = await Promise.all([
      rpc(store, "bots/list", {}),
      optional(rpc(store, "spaces/list", {})),
      ownVault(store),
      chosen.length ? optional(rpc(store, "bots/listArchived", {})) : [],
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
      ownVault: own,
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

  vaultActivity: async ([name], store) => {
    const uses = await rpc(store, "vault/activity", { scope: SCOPE, name });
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

  revealVaultItem: ([name], store) =>
    revealed(store, name, () => rpc(store, "vault/reveal", { scope: SCOPE, name })),

  // Confirms it's the person with their password or emailed code, then shows the item.
  // A refused entry keeps the prompt, with why, so the person can try again.
  confirmVaultItem: async ([name, secret, method], store) => {
    try {
      await auth(store, "confirm-identity", {
        method: "POST",
        body: method === "code" ? { code: secret.trim() } : { password: secret },
      });
    } catch (error) {
      rethrowBake(error);
      const message = error instanceof ApiError ? error.message : "Could not continue.";
      return { ...NO_REVEAL(blankDraft("login", false)), confirm: true, method, error: message };
    }
    return revealed(store, name, () => rpc(store, "vault/reveal", { scope: SCOPE, name }));
  },

  saveVaultItem: async ([draft, choosable], store) => {
    let name = "";
    let notice = "";
    const { error } = await reply(async () => {
      const input = vaultPut(draft, choosable);
      const saved = await rpc(store, "vault/put", input);
      name = saved.name;
      // An older server drops what it doesn't know silently, but the item is saved, so say what.
      notice = vaultSaveDrops(input, saved)
        .map((drop) => DROP_TEXT[drop])
        .join(" ");
    });
    return { error, name, notice };
  },

  removeVaultItem: ([name], store) =>
    reply(async () => {
      await rpc(store, "vault/remove", { scope: SCOPE, name });
    }),
};
