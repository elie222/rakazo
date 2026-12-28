import type { ContactFields, LoginFieldInput, MessageBlock, RpcInput } from "@rakazo/contracts";
import {
  encodeCardSecret,
  encodeContactSecret,
  LoginSecretValue,
  loginCardFields,
  normalizeOneTimeCode,
  parseCardExpiry,
} from "@rakazo/contracts";
import { siteHost } from "../integrations/vault.js";
import { ClientError } from "../primitives/client-error.js";

type AskBlock = Extract<MessageBlock, { kind: "ask" }>;
type AskAnswer = Pick<RpcInput<"threads/answer">, "answer" | "fields" | "remember" | "dismiss">;

type Field = {
  key: string;
  label: string;
  kind: "text" | "secret" | "lines" | "toggle";
  required: boolean;
  value: string;
};

export class SecretInputError extends ClientError {
  constructor(message: string) {
    super("BAD_REQUEST", message);
  }
}

const REMEMBER = "remember";

const field = (key: string, label: string, kind: Field["kind"], required = true): Field => ({
  key,
  label,
  kind,
  value: "",
  required,
});

const CARD_FIELDS = [
  field("number", "Card number", "text"),
  field("expiry", "Expiry", "text"),
  field("cvc", "Security code", "secret", false),
  field("name", "Name on card", "text", false),
];

/** Every field of the shared contact, by its key: one added or renamed there fails to build here. */
const CONTACT_LABELS: Record<keyof ContactFields, string> = {
  name: "Full name",
  line1: "Address",
  line2: "Address line 2",
  city: "City",
  region: "State or region",
  postalCode: "ZIP or postal code",
  country: "Country",
  phone: "Phone",
  email: "Email",
};

const CONTACT_FIELDS = Object.entries(CONTACT_LABELS).map(([key, label]) =>
  field(key, label, "text", false),
);

type SecretForm = "login" | "card" | "contact" | "value";

function secretForm(block: AskBlock): SecretForm {
  const type = block.credential?.auth.type;
  return type === "login" || type === "card" || type === "contact" ? type : "value";
}

/** What a request for something protected asks to be typed. */
export function secretFields(block: AskBlock): Field[] {
  const form = secretForm(block);
  if (form === "card") return CARD_FIELDS;
  if (form === "contact") return CONTACT_FIELDS;
  if (form === "login") {
    const labels = block.loginFields ?? ["Username", "Password"];
    return [
      ...loginCardFields(block.loginFields).map((login, index) =>
        field(`login-${index}`, labels[index] ?? login.label, login.hidden ? "secret" : "text"),
      ),
      { ...field(REMEMBER, "Save to Vault", "toggle", false), value: "true" },
    ];
  }
  const label =
    block.purpose === "password" ? "Password" : block.purpose === "api_key" ? "API key" : "Code";
  // A command variable can be a pasted key of many lines.
  return [field("value", label, block.credential?.auth.type === "command" ? "lines" : "secret")];
}

export function secretSubmitLabel(block: AskBlock): string {
  return block.oneTimeCode ? "Continue" : "Save";
}

/** Where what is typed goes, said under the request: the site, or whose code it is. */
export function secretDestination(block: AskBlock, open: boolean): string {
  const form = secretForm(block);
  const lines = [
    block.oneTimeCode
      ? `Only enter a code ${siteHost(block.oneTimeCode.origin)} sent you.`
      : form === "login" && block.credential
        ? siteHost(block.credential.origin)
        : form === "value" && block.credential?.auth.type !== "command"
          ? (block.credential?.origin ?? "")
          : "",
    block.oneTimeCode ? (block.detail ?? "") : "",
    open && block.sharedBrowser
      ? "The bot's browser stays signed in for everyone in this space"
      : "",
    open && block.replaces ? `Replaces the login saved for ${block.replaces.origin}` : "",
  ];
  return lines.filter(Boolean).join("\n");
}

/** What a request's answer sends, from the values typed into its fields, in their order. */
export function secretAnswer(block: AskBlock, dismiss: boolean, values: string[]): AskAnswer {
  if (dismiss) return { answer: "", dismiss: true };
  const fields = secretFields(block);
  const typed = (key: string) => values[fields.findIndex((entry) => entry.key === key)] ?? "";
  switch (secretForm(block)) {
    case "login": {
      const logins: LoginFieldInput[] = loginCardFields(block.loginFields).map((login, index) => ({
        ...login,
        label: block.loginFields?.[index] ?? login.label,
        value: typed(`login-${index}`),
      }));
      if (!LoginSecretValue.safeParse({ fields: logins }).success)
        throw new SecretInputError("Fill in every field.");
      return {
        answer: "",
        fields: logins,
        ...(typed(REMEMBER) === "true" ? {} : { remember: false as const }),
      };
    }
    case "card": {
      const expiry = parseCardExpiry(typed("expiry"));
      if (!expiry) throw new SecretInputError("Check the expiry.");
      try {
        return {
          answer: encodeCardSecret({
            number: typed("number"),
            ...expiry,
            cvc: typed("cvc"),
            name: typed("name"),
          }),
        };
      } catch {
        throw new SecretInputError("Check the card details.");
      }
    }
    case "contact": {
      const contact = Object.fromEntries(CONTACT_FIELDS.map(({ key }) => [key, typed(key)]));
      try {
        return { answer: encodeContactSecret(contact) };
      } catch {
        throw new SecretInputError("Fill in at least one field.");
      }
    }
    case "value": {
      const value = typed("value");
      if (block.oneTimeCode && !normalizeOneTimeCode(value))
        throw new SecretInputError("Check the code.");
      if (!value) throw new SecretInputError("Fill in every field.");
      return { answer: value };
    }
  }
}
