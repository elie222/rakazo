import type {
  MessageBlock,
  RpcInput,
  ToolQuestionDraft,
  ToolQuestionField,
} from "@rakazo/contracts";
import {
  toolApprovalChoices,
  toolQuestionInitialDraft,
  toolQuestionReceipt,
  toolQuestionSentValues,
  toolQuestionShownStatus,
} from "@rakazo/contracts";
import { useState } from "react";

export type ToolAnswer = Pick<RpcInput<"threads/answerToolQuestion">, "action" | "values">;

export function useToolQuestion(
  block: Extract<MessageBlock, { kind: "tool_question" }>,
  answer: {
    input?: ToolAnswer;
    pending: boolean;
    error: Error | null;
    run: (input: ToolAnswer) => void;
  },
) {
  const { fields } = block.question;
  const [values, setValues] = useState(() => toolQuestionInitialDraft(fields));
  const sent = answer.input && !answer.pending && !answer.error ? answer.input.action : undefined;
  const status = toolQuestionShownStatus(block.status, sent, block.expiresAt);
  const approval = toolApprovalChoices(fields);
  const choice = answer.input?.values?.approval_choice;
  const receipt = toolQuestionReceipt(
    status,
    approval && sent === "accept" && typeof choice === "string" ? choice : undefined,
  );
  return {
    status,
    approval,
    receipt,
    accept(draft: ToolQuestionDraft = values) {
      answer.run({ action: "accept", values: toolQuestionSentValues(fields, draft) });
    },
    decline() {
      answer.run({ action: "decline" });
    },
    fieldProps(field: ToolQuestionField) {
      return {
        field,
        value: values[field.name],
        disabled: answer.pending,
        onChange: (value: ToolQuestionDraft[string]) =>
          setValues((now) => ({ ...now, [field.name]: value })),
      };
    },
  };
}
