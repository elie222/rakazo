import type {
  MessageBlock,
  RpcInput,
  ToolQuestionDraft,
  ToolQuestionField,
} from "@rakazo/contracts";
import {
  secretAnswer as answerInput,
  secretFields as inputFields,
  SecretInputError,
  secretAnswerRefusal,
  toolQuestionInitialDraft,
  toolQuestionSentValues,
} from "@rakazo/core/thread-cards";

export { secretDestination, secretSubmitLabel } from "@rakazo/core/thread-cards";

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

export function secretFields(block: AskBlock): Field[] {
  return inputFields(block).map((field) => ({ ...field, choices: [], description: "" }));
}

/** A request's answer once it was given: turned down, used once, or saved to the Vault. */
export function secretOutcome(block: AskBlock): { state: string; note: string } {
  if (block.dismissed) return { state: "closed", note: "Dismissed" };
  return {
    state: "approved",
    note: block.remembered === false || block.oneTimeCode ? "Sent" : "Saved",
  };
}

export function secretAnswer(block: AskBlock, optionId: string, values: string[]): AskAnswer {
  return answerInput(block, optionId === DISMISS, values);
}

/**
 * Why a secret answer was refused, in fixed words: any other server error could echo what was
 * typed, so it is never shown.
 */
export function secretRefusal(error: unknown): Refusal {
  if (error instanceof Refusal) return error;
  if (error instanceof SecretInputError) return new Refusal(error.message);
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
