import type {
  BotSecretMetadata,
  ContactFields,
  VaultKind,
  VaultPolicy,
  VaultRevealed,
} from "@rakazo/contracts";
import { BotSecretName, cardExpiry, commandVariableName } from "@rakazo/contracts/bot-secrets";
import {
  hasVaultAccess,
  otherSitesText,
  VAULT_KINDS,
  vaultItemSubtitle,
  vaultKind,
} from "@rakazo/contracts/vault-items";
import { siteHost } from "@rakazo/core/vault";
import type { Result } from "../../app.contract.d.ts";

type Field = Result<"vault">["items"][number]["fields"][number];
export type Draft = Result<"vault">["blanks"][number];
type Contact = Draft["contact"];

/** The scope every Vault call is sent with: the account's own vault. */
export const SCOPE = "account" as const;

export const KIND_ONE: Record<VaultKind, string> = {
  login: "Login",
  card: "Card",
  contact: "Contact",
  api_key: "API key",
  variable: "Variable",
};

export const KIND_MANY: Record<VaultKind, string> = {
  login: "Logins",
  card: "Cards",
  contact: "Contacts",
  api_key: "Keys",
  variable: "Variables",
};

const NEW_HEADING: Record<VaultKind, string> = {
  login: "New login",
  card: "New card",
  contact: "New contact",
  api_key: "New API key",
  variable: "New variable",
};

export const POLICY_LABELS: Record<VaultPolicy, string> = {
  allow: "Allow",
  ask: "Ask first",
  off: "Block",
};

export const OWN_VAULT_TEXT =
  "This Space keeps its own vault, so its bots can't use account items.";

const MASK = "••••••••";

/**
 * The items as last listed, by name: a reveal and a save read the item's saved settings from here,
 * so the screen never sends them back. Metadata only, never a protected value.
 */
export const listed = new Map<string, BotSecretMetadata>();

/** What the newest read also found: whether the Space keeps its own vault. `reads` orders the reads. */
export const lastList = { ownVault: false, reads: 0 };

export type Readable = BotSecretMetadata & { auth: NonNullable<BotSecretMetadata["auth"]> };

/** An item that can be edited: its settings still read and its name still saves. */
export function readable(item: BotSecretMetadata): Readable | null {
  return item.auth && BotSecretName.safeParse(item.name).success ? (item as Readable) : null;
}

export function subtitle(item: BotSecretMetadata): string {
  if (!item.auth) return item.origin;
  return vaultItemSubtitle(item, { apiKey: "API key", expires: (date) => `Expires ${date}` });
}

export function searchKey(text: string): string {
  // Lowercasing can create new composable sequences, so normalize again afterward.
  return text.normalize("NFC").toLowerCase().normalize("NFC");
}

function field(key: string, label: string, value: string, options: Partial<Field> = {}): Field {
  return {
    key,
    label,
    value,
    secret: false,
    hidden: false,
    mono: false,
    copy: true,
    ...options,
  };
}

function masked(key: string, label: string, value = MASK): Field {
  return field(key, label, value, { secret: true, hidden: true, mono: true, copy: false });
}

function shown(key: string, label: string, value: string): Field {
  return field(key, label, value, { secret: true, mono: true, copy: true });
}

function addressLines(contact: Partial<ContactFields>): string {
  const place = [contact.city, [contact.region, contact.postalCode].filter(Boolean).join(" ")]
    .filter(Boolean)
    .join(", ");
  return [contact.line1, contact.line2, place, contact.country].filter(Boolean).join("\n");
}

/** What an item's details say of which bots may use it, or "" when every bot may. */
function botsLine(kind: VaultKind, item: BotSecretMetadata, ownVault: boolean): string {
  if (ownVault) return OWN_VAULT_TEXT;
  const blocked = item.policy === "off";
  const policy =
    hasVaultAccess(kind) && item.policy && item.policy !== "allow"
      ? POLICY_LABELS[item.policy]
      : "";
  const bots =
    blocked || item.allBots !== false ? "" : item.botIds?.length ? "Chosen bots" : "No bots";
  return [policy, bots].filter(Boolean).join(", ");
}

/**
 * An item's lines, as its details show them: protected values as dots, or with `revealed` their
 * values, which then live only in the answer that shows them.
 */
export function itemFields(
  item: BotSecretMetadata,
  ownVault: boolean,
  revealed?: VaultRevealed,
): Field[] {
  const entry = readable(item);
  if (!entry) return [];
  const { auth, preview } = entry;
  const kind = vaultKind(auth.type);
  const rows: Field[] = [];
  const add = (key: string, label: string, value: string | undefined, mono = false) => {
    if (value) rows.push(field(key, label, value, { mono }));
  };
  if (kind === "login") {
    add("site", "Site", siteHost(entry.origin));
    add("also-on", "Also on", otherSitesText(entry.alsoOn ?? []));
    if (revealed && "fields" in revealed) {
      revealed.fields.forEach((login, index) => {
        rows.push(
          login.hidden
            ? shown(`field-${index}`, login.label, login.value)
            : field(`field-${index}`, login.label, login.value),
        );
      });
      if (revealed.otp) rows.push(shown("otp", "Authenticator key", revealed.otp));
    } else {
      add("username", "Username", preview?.username);
      rows.push(masked("password", "Password"));
      if (preview?.otp) rows.push(masked("otp", "Authenticator key"));
    }
  } else if (kind === "card") {
    const card = preview?.card;
    const full = revealed && "card" in revealed ? revealed.card : undefined;
    rows.push(
      full
        ? shown("number", "Number", full.number.replace(/(\d{4})(?=\d)/g, "$1 "))
        : masked("number", "Number", card ? `•••• ${card.last4}` : MASK),
    );
    // A reveal holds every detail; the list's preview may have none.
    const details = full ?? card;
    add("expires", "Expires", details ? cardExpiry(details) : undefined);
    rows.push(
      full ? shown("cvc", "Security code", full.cvc ?? "") : masked("cvc", "Security code", "•••"),
    );
    add("name", "Name on card", details?.name);
    // A billing contact removed since the card was saved shows as no billing address.
    const billing = details?.billing ? listed.get(details.billing) : undefined;
    if (billing) rows.push(field("billing", "Billing address", billing.title, { copy: false }));
  } else if (kind === "contact") {
    const contact: Partial<ContactFields> = preview?.contact ?? {};
    add("name", "Full name", contact.name);
    add("address", "Address", addressLines(contact));
    add("phone", "Phone", contact.phone);
    add("email", "Email", contact.email);
  } else {
    if (auth.type === "command") {
      add("variable", "Variable", `$${commandVariableName(entry.name)}`, true);
    } else {
      add("site", "Site", entry.origin);
      rows.push(
        field(
          "type",
          "Type",
          auth.type === "header"
            ? `Header ${auth.name}`
            : auth.type === "basic"
              ? `Basic auth (${auth.username})`
              : "Bearer token",
          { copy: false },
        ),
      );
    }
    rows.push(
      revealed && "value" in revealed
        ? shown("value", "Value", revealed.value)
        : masked("value", "Value"),
    );
  }
  if (entry.note) rows.push(field("note", "When to use", entry.note, { copy: false }));
  const bots = botsLine(kind, entry, ownVault);
  if (bots) rows.push(field("bots", "Bots", bots, { copy: false }));
  return rows;
}

const EMPTY_CONTACT: Contact = {
  name: "",
  line1: "",
  line2: "",
  city: "",
  region: "",
  postalCode: "",
  country: "",
  phone: "",
  email: "",
};

/** A new item's form: a login starts with a username and a hidden password. */
export function blankDraft(kind: VaultKind, choosable: boolean): Draft {
  return {
    kind,
    name: "",
    heading: NEW_HEADING[kind],
    title: "",
    titleHint: kind === "contact" ? "Home" : "",
    note: "",
    origin: "",
    variable: "",
    apiAuth: "bearer",
    headerName: "",
    basicUsername: "",
    value: "",
    fields: [
      { id: 0, label: "Username", value: "", hidden: false },
      { id: 1, label: "Password", value: "", hidden: true },
    ],
    otp: "",
    savedOtp: "",
    otpShown: false,
    alsoOn: "",
    alsoOnShown: false,
    number: "",
    numberHint: "",
    expiry: "",
    cvc: "",
    cardName: "",
    billing: "",
    contact: EMPTY_CONTACT,
    policy: "allow",
    // Without a choice to make, nothing about the bots is sent.
    allBots: choosable,
    botIds: [],
  };
}

/**
 * A saved item's form. A login or card starts from its revealed value, so a save sends all of it;
 * a key's or variable's value is never shown here and stays saved until a new one is typed.
 */
export function itemDraft(item: Readable, revealed?: VaultRevealed): Draft {
  const kind = vaultKind(item.auth.type);
  const base = blankDraft(kind, item.allBots !== undefined);
  const login = revealed && "fields" in revealed ? revealed : undefined;
  const card = revealed && "card" in revealed ? revealed.card : undefined;
  const contact = item.preview?.contact ?? {};
  const billing = card?.billing && listed.has(card.billing) ? card.billing : "";
  return {
    ...base,
    name: item.name,
    heading: item.title,
    title: item.title,
    titleHint: item.title,
    note: item.note,
    origin: item.origin,
    variable: commandVariableName(item.name),
    apiAuth: item.auth.type === "header" || item.auth.type === "basic" ? item.auth.type : "bearer",
    headerName: item.auth.type === "header" ? item.auth.name : "",
    basicUsername: item.auth.type === "basic" ? item.auth.username : "",
    fields: login
      ? login.fields.map((entry, id) => ({ id, ...entry }))
      : base.fields.map((entry) =>
          entry.hidden ? entry : { ...entry, value: item.preview?.username ?? "" },
        ),
    otp: login?.otp ?? "",
    savedOtp: login?.otp ?? "",
    otpShown: Boolean(login?.otp),
    alsoOn: item.alsoOn?.join(", ") ?? "",
    alsoOnShown: Boolean(item.alsoOn?.length),
    number: card?.number ?? "",
    numberHint: item.preview?.card ? `•••• ${item.preview.card.last4}` : "",
    expiry: card ? cardExpiry(card) : "",
    cvc: card?.cvc ?? "",
    cardName: card?.name ?? "",
    billing,
    contact: {
      ...EMPTY_CONTACT,
      ...Object.fromEntries(Object.entries(contact).filter(([, value]) => value)),
    },
    policy: item.policy ?? "allow",
    allBots: item.allBots ?? true,
    botIds: item.botIds ?? [],
  };
}

/** The kinds the list holds, in the New menu's order. */
export function kindsPresent(items: readonly BotSecretMetadata[]): VaultKind[] {
  const present = new Set(items.flatMap((item) => (item.auth ? [vaultKind(item.auth.type)] : [])));
  return VAULT_KINDS.filter((kind) => present.has(kind));
}
