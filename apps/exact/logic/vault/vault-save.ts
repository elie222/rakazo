import type { VaultKind } from "@rakazo/contracts";
import type { VaultPutInput } from "@rakazo/contracts/bot-secrets";
import {
  BotSecretName,
  CardSecretValue,
  ContactSecretValue,
  commandVariableName,
  commandVariableProblem,
  encodeCardSecret,
  encodeContactSecret,
  encodeLoginSecret,
  LoginSecretValue,
  parseCardExpiry,
  VAULT_ALSO_ON_LIMIT,
} from "@rakazo/contracts/bot-secrets";
import { VAULT_KINDS } from "@rakazo/contracts/vault-items";
import type { VaultSaveDrop } from "@rakazo/core/vault";
import { vaultLoginSave } from "@rakazo/core/vault";
import type { input } from "zod";
import { Refusal } from "../api/client.ts";
import type { Draft } from "./vault-items.ts";
import { readable } from "./vault-items.ts";
import type { VaultTarget } from "./vault-target.ts";

type PutInput = input<typeof VaultPutInput>;
type Destination = PutInput["destination"];

export const DROP_TEXT: Record<VaultSaveDrop, string> = {
  ask: "Saved, but this server can't ask you first.",
  block: "Saved, but this server can't block bots yet.",
  bots: "Saved, but this server can't limit an item to chosen bots.",
  alsoOn: "Saved, but this server fills logins only on their own site.",
  authenticatorKey: "Saved, but this server can't keep authenticator keys yet.",
};

function draftKind(draft: Draft): VaultKind {
  const kind = VAULT_KINDS.find((candidate) => candidate === draft.kind);
  if (!kind) throw new Refusal("Something went wrong. Try again.");
  return kind;
}

function variableName(draft: Draft): string {
  return draft.variable.trim().toLowerCase();
}

/** The value a save sends, or undefined when a saved key or variable keeps its own. */
function draftValue(kind: VaultKind, draft: Draft): string | undefined {
  if (kind === "login") {
    const fields = draft.fields.map(({ label, value, hidden }) => ({ label, value, hidden }));
    const login = LoginSecretValue.safeParse({ fields });
    if (!login.success) throw new Refusal(login.error.issues[0]?.message ?? "Check the fields.");
    return encodeLoginSecret({ fields });
  }
  if (kind === "card") {
    const expiry = parseCardExpiry(draft.expiry);
    if (!expiry) throw new Refusal("Enter the expiry as MM/YY.");
    const card = CardSecretValue.safeParse({
      number: draft.number,
      ...expiry,
      cvc: draft.cvc,
      name: draft.cardName,
      ...(draft.billing ? { billing: draft.billing } : {}),
    });
    if (!card.success) throw new Refusal(card.error.issues[0]?.message ?? "Check the card.");
    return encodeCardSecret(card.data);
  }
  if (kind === "contact") {
    const contact = ContactSecretValue.safeParse(draft.contact);
    if (!contact.success) throw new Refusal("Fill in at least one field.");
    return encodeContactSecret(contact.data);
  }
  if (draft.value.length > 0) return draft.value;
  if (!draft.name) throw new Refusal("Enter a value.");
  return undefined;
}

function newDestination(kind: VaultKind, draft: Draft): Destination {
  const origin = draft.origin.trim();
  if ((kind === "login" || kind === "api_key") && !origin) throw new Refusal("Enter a site.");
  if (kind === "login") return { origin, auth: { type: "login" } };
  if (kind === "api_key") {
    if (draft.apiAuth === "header") {
      const name = draft.headerName.trim();
      if (!name) throw new Refusal("Enter a header name.");
      return { origin, auth: { type: "header", name } };
    }
    if (draft.apiAuth === "basic") {
      const username = draft.basicUsername.trim();
      if (!username) throw new Refusal("Enter a username.");
      return { origin, auth: { type: "basic", username } };
    }
    return { origin, auth: { type: "bearer" } };
  }
  if (kind === "variable") {
    const name = variableName(draft);
    if (!name || !BotSecretName.safeParse(name).success)
      throw new Refusal("Use letters, numbers and _, starting with a letter.");
    if (commandVariableProblem(commandVariableName(name)))
      throw new Refusal(`$${commandVariableName(name)} is reserved. Choose another name.`);
    return { name, auth: { type: "command" } };
  }
  return { auth: { type: kind } };
}

/**
 * What Save sends for a draft, as both other apps' editors send it: the item's value, labels, Bots
 * setting and a login's key and other sites, each only when it changed. Throws what to fix.
 */
export function vaultPut(
  draft: Draft,
  choosable: boolean,
  everySpace: boolean,
  { scope, list }: VaultTarget,
): PutInput {
  const kind = draftKind(draft);
  const saved = draft.name ? list.items.get(draft.name) : undefined;
  const item = saved && readable(saved);
  if (draft.name && !item)
    throw new Refusal("This item can't be edited. Remove it and add it again.");
  const destination: Destination = item
    ? kind === "variable" || kind === "card" || kind === "contact"
      ? { name: item.name, auth: item.auth }
      : { name: item.name, origin: item.origin, auth: item.auth }
    : newDestination(kind, draft);
  let value = draftValue(kind, draft);
  let alsoOn: string[] | undefined;
  if (kind === "login") {
    const login = vaultLoginSave({
      fields: value === undefined ? undefined : JSON.parse(value).fields,
      otp: draft.otp,
      savedOtp: draft.savedOtp,
      alsoOn: draft.alsoOn,
      savedAlsoOn: item?.alsoOn?.join(", ") ?? "",
      asking: false,
    });
    if (login.keyUnreadable) throw new Refusal("This authenticator key can't be read.");
    if (login.sites === "invalid")
      throw new Refusal("Enter each site as an HTTPS address a login can be saved for.");
    if (login.sites === "too_many") throw new Refusal(`Up to ${VAULT_ALSO_ON_LIMIT} sites.`);
    if (!login.save) throw new Refusal("Check the fields.");
    value = login.save.value ?? value;
    alsoOn = login.save.alsoOn;
  }
  // A title is sent only when it changed: one read from the item would freeze it.
  const title = draft.title.trim();
  const policy = draft.policy === "ask" || draft.policy === "off" ? draft.policy : "allow";
  const savedAccess = { allBots: item?.allBots ?? true, botIds: item?.botIds ?? [] };
  const accessChanged =
    choosable &&
    (draft.allBots !== savedAccess.allBots || draft.botIds.join() !== savedAccess.botIds.join());
  return {
    scope,
    ...(scope === "account" && everySpace ? { everySpace: true } : {}),
    destination,
    ...(value !== undefined ? { value } : {}),
    ...(title !== (item?.title ?? "") ? { title } : {}),
    note: draft.note.trim(),
    ...(policy !== (item?.policy ?? "allow") ? { policy } : {}),
    ...(accessChanged
      ? { allBots: draft.allBots, ...(draft.allBots ? {} : { botIds: draft.botIds }) }
      : {}),
    ...(alsoOn ? { alsoOn } : {}),
  };
}
