import type {
  ContactFields,
  LoginFieldInput,
  MessageBlock,
  RpcInput,
  ToolQuestionDraft,
  ToolQuestionField,
} from "@rakazo/contracts";
import {
  encodeCardSecret,
  encodeContactSecret,
  LoginSecretValue,
  loginCardFields,
  normalizeOneTimeCode,
  parseCardExpiry,
  secretAnswerRefusal,
  siteHost,
  toolQuestionInitialDraft,
  toolQuestionSentValues,
} from "@rakazo/core/thread-cards";
import type { Result } from "../../app.contract.d.ts";
import { ApiError, Refusal } from "../api/client.ts";

type Row = Result<"thread">["rows"][number];
type Field = Row["fields"][number];
type AskBlock = Extract<MessageBlock, { kind: "ask" }>;
type ToolQuestionBlock = Extract<MessageBlock, { kind: "tool_question" }>;
type AskAnswer = Pick<RpcInput<"threads/answer">, "answer" | "fields" | "remember" | "dismiss">;

/** The option that turns a request down, and the one that sends what was typed. */
export const DISMISS = "dismiss";
export const SUBMIT = "submit";
export const DECLINE = "decline";
const REMEMBER = "remember";

const field = (key: string, label: string, kind: string, required = true): Field => ({
  key,
  label,
  kind,
  value: "",
  required,
  choices: [],
  description: "",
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

/** A request's answer once it was given: turned down, used once, or saved to the Vault. */
export function secretOutcome(block: AskBlock): { state: string; note: string } {
  if (block.dismissed) return { state: "closed", note: "Dismissed" };
  return {
    state: "approved",
    note: block.remembered === false || block.oneTimeCode ? "Sent" : "Saved",
  };
}

/** What a request's answer sends, from the values typed into its fields, in their order. */
export function secretAnswer(block: AskBlock, optionId: string, values: string[]): AskAnswer {
  if (optionId === DISMISS) return { answer: "", dismiss: true };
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
        throw new Refusal("Fill in every field.");
      return {
        answer: "",
        fields: logins,
        ...(typed(REMEMBER) === "true" ? {} : { remember: false as const }),
      };
    }
    case "card": {
      const expiry = parseCardExpiry(typed("expiry"));
      if (!expiry) throw new Refusal("Check the expiry.");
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
        throw new Refusal("Check the card details.");
      }
    }
    case "contact": {
      const contact = Object.fromEntries(CONTACT_FIELDS.map(({ key }) => [key, typed(key)]));
      try {
        return { answer: encodeContactSecret(contact) };
      } catch {
        throw new Refusal("Fill in at least one field.");
      }
    }
    case "value": {
      const value = typed("value");
      if (block.oneTimeCode && !normalizeOneTimeCode(value)) throw new Refusal("Check the code.");
      if (!value) throw new Refusal("Fill in every field.");
      return { answer: value };
    }
  }
}

/**
 * Why a secret answer was refused, in fixed words: any other server error could echo what was
 * typed, so it is never shown.
 */
export function secretRefusal(error: unknown): Refusal {
  if (error instanceof Refusal) return error;
  switch (secretAnswerRefusal(error)) {
    case "blocked":
      return new Refusal(
        "This item is blocked for bots. Allow it in the Vault, or dismiss the request.",
      );
    case "unchosen":
      return new Refusal(
        "This bot can't use this item. Change it in the Vault, or dismiss the request.",
      );
    case "full":
      return new Refusal("Your Vault is full. Remove items you no longer need, then try again.");
    default:
      // Only the status: the server's words could hold what was typed.
      console.warn(
        "Could not submit a secret answer.",
        error instanceof ApiError ? error.status : "Unexpected error",
      );
      return new Refusal("Could not submit this answer.");
  }
}

function questionField(entry: ToolQuestionField, start: ToolQuestionDraft[string]): Field {
  const base = {
    key: entry.name,
    label: entry.label || entry.name,
    required: entry.required,
    description: entry.description ?? "",
  };
  if (entry.type === "boolean")
    return {
      ...base,
      kind: "toggle",
      value: start === undefined ? "" : String(start),
      choices: [],
    };
  if (entry.type === "choice")
    return {
      ...base,
      kind: "choice",
      value: typeof start === "string" ? start : "",
      // An optional choice can go back to no answer.
      choices: [...(entry.required ? [] : [{ value: "", label: "None" }]), ...entry.options].map(
        (option) => ({ id: option.value, letter: "", label: option.label, chosen: false }),
      ),
    };
  return {
    ...base,
    kind: entry.type === "number" ? "number" : "text",
    value: typeof start === "string" ? start : "",
    choices: [],
  };
}

/**
 * A tool's question as an ask row. Its words are the tool server's, so they are shown as plain
 * text under the name of the app that asked, never as Markdown.
 */
export function toolQuestionRow(
  block: ToolQuestionBlock,
  answerable: boolean,
): Pick<Row, "text" | "detail" | "code" | "note" | "state" | "options" | "fields"> {
  const base = {
    text: block.question.source,
    detail: block.question.message,
    code: false,
    options: [],
    fields: [],
  };
  if (block.status === "accepted") return { ...base, state: "approved", note: "Sent" };
  if (block.status === "declined") return { ...base, state: "closed", note: "Declined" };
  if (block.status === "expired") return { ...base, state: "closed", note: "Expired" };
  if (!answerable) return { ...base, state: "closed", note: "No longer active" };
  const start = toolQuestionInitialDraft(block.question.fields);
  return {
    ...base,
    state: "open",
    note: "",
    fields: block.question.fields.map((entry) => questionField(entry, start[entry.name])),
    options: [
      { id: DECLINE, letter: "", label: "Decline", chosen: false },
      { id: SUBMIT, letter: "", label: "Accept", chosen: false },
    ],
  };
}

/** What a tool's question is answered with, from the values typed into its fields. */
export function toolQuestionAnswer(
  block: ToolQuestionBlock,
  optionId: string,
  values: string[],
): Pick<RpcInput<"threads/answerToolQuestion">, "action" | "values"> {
  if (optionId === DECLINE) return { action: "decline" };
  const { fields } = block.question;
  const draft: ToolQuestionDraft = Object.fromEntries(
    fields.map((entry, index) => {
      const value = values[index] ?? "";
      if (entry.type !== "boolean") return [entry.name, value];
      // An optional yes or no never touched sends nothing, as on the other clients; one turned off
      // sends no.
      return [entry.name, value === "" ? undefined : value === "true"];
    }),
  );
  return { action: "accept", values: toolQuestionSentValues(fields, draft) };
}
