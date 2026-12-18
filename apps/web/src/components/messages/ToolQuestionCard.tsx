import { Trans, useLingui } from "@lingui/react/macro";
import type { ThreadMessage, ToolQuestionDraft, ToolQuestionField } from "@rakazo/contracts";
import {
  toolApprovalChoices,
  toolApprovalText,
  toolQuestionInitialDraft,
  toolQuestionReceipt,
  toolQuestionSentValues,
  toolQuestionShownStatus,
} from "@rakazo/contracts";
import { toolApprovalLabel, toolApprovalSource } from "@rakazo/i18n/approval-action";
import {
  Button,
  Checkbox,
  Field,
  FieldDescription,
  FieldLabel,
  Input,
  OptionSelect,
} from "@rakazo/ui-web";
import { useId, useState } from "react";
import type { ArtifactTarget } from "../../lib/pages/artifact-open";
import { useSave } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { Notice } from "../Notice";
import { ChatCard, ChatCardActions, ChatCardHeader } from "./ChatCard";
import { ChatCardStatus } from "./ChatCardStatus";

type ToolQuestionBlock = Extract<ThreadMessage["blocks"][number], { kind: "tool_question" }>;

const INPUT_TYPES = { email: "email", uri: "url", date: "date", "date-time": "datetime-local" };

function QuestionField({
  field,
  value,
  disabled,
  onChange,
}: {
  field: ToolQuestionField;
  value: ToolQuestionDraft[string];
  disabled: boolean;
  onChange: (value: ToolQuestionDraft[string]) => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const description = field.description ? (
    <FieldDescription>{field.description}</FieldDescription>
  ) : null;
  if (field.type === "boolean")
    return (
      <Field orientation="horizontal" className="items-start gap-3">
        <Checkbox
          id={id}
          checked={value === true}
          disabled={disabled}
          onCheckedChange={(checked) => onChange(checked === true)}
        />
        <div className="flex flex-col gap-0.5">
          <FieldLabel htmlFor={id}>{field.label}</FieldLabel>
          {description}
        </div>
      </Field>
    );
  return (
    <Field>
      <FieldLabel htmlFor={id}>{field.label}</FieldLabel>
      {field.type === "choice" ? (
        <OptionSelect
          id={id}
          value={typeof value === "string" ? value : null}
          // An optional choice can go back to no answer.
          options={
            field.required ? field.options : [{ value: "", label: t`None` }, ...field.options]
          }
          disabled={disabled}
          required={field.required}
          onValueChange={onChange}
        />
      ) : (
        <Input
          id={id}
          type={
            field.type === "number" ? "number" : field.format ? INPUT_TYPES[field.format] : "text"
          }
          required={field.required}
          disabled={disabled}
          value={
            field.type === "text" && field.format === "date-time"
              ? localDateTime(value)
              : value === undefined
                ? ""
                : String(value)
          }
          {...(field.type === "number"
            ? { min: field.minimum, max: field.maximum, step: field.integer ? 1 : "any" }
            : { minLength: field.minLength, maxLength: field.maxLength })}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
      {description}
    </Field>
  );
}

/**
 * A question a tool's server asked while its call waits. Every word of it is the server's: it is
 * shown as inert text, including the emphasized parts of approval prompts.
 */
export function ToolQuestionCard({
  block,
  messageId,
  target,
  canAnswer,
}: {
  block: ToolQuestionBlock;
  messageId: string;
  target: ArtifactTarget;
  canAnswer: boolean;
}) {
  const { t } = useLingui();
  const { question } = block;
  const [values, setValues] = useState<ToolQuestionDraft>(() =>
    toolQuestionInitialDraft(question.fields),
  );
  const answer = useSave({
    save: (input: { action: "accept" | "decline"; values?: ToolQuestionDraft }, rpc) =>
      rpc.threads.answerToolQuestion({
        ...target,
        messageId,
        action: input.action,
        ...(input.values ? { values: toolQuestionSentValues(question.fields, input.values) } : {}),
      }),
  });
  const sent = answer.input && !answer.pending && !answer.error ? answer.input.action : undefined;
  const status = toolQuestionShownStatus(block.status, sent);
  const approval = toolApprovalChoices(question.fields);
  const receipt = toolQuestionReceipt(
    status,
    approval && sent === "accept" ? answer.input?.values?.approval_choice : undefined,
  );
  const open = status === "pending" && canAnswer;
  return (
    <ChatCard data-testid="tool-question-card">
      <ChatCardHeader
        label={
          approval ? toolApprovalSource(question.source, question.requestedBy) : question.source
        }
        className="font-normal"
      />
      <p className="mt-1 whitespace-pre-wrap break-words text-body-lg leading-[1.5] text-foreground">
        {approval
          ? toolApprovalText(question.message).map((part, i) =>
              part.strong ? (
                <strong className="font-semibold" key={i}>
                  {part.text}
                </strong>
              ) : (
                part.text
              ),
            )
          : question.message}
      </p>
      {open ? (
        <>
          {approval ? (
            <div className="mt-3 flex flex-col gap-2">
              {approval.label || approval.description ? (
                <div className="break-words text-body text-muted-foreground">
                  {approval.label}
                  {approval.description ? <p>{approval.description}</p> : null}
                </div>
              ) : null}
              {approval.actions.map((option) => (
                <Button
                  key={option.value}
                  type="button"
                  className="h-auto min-h-9 whitespace-normal break-words py-2"
                  variant={option.primary ? "default" : "secondary"}
                  disabled={answer.pending}
                  onClick={() => answer.run({ action: "accept", values: option.values })}
                >
                  {toolApprovalLabel(option.value)}
                </Button>
              ))}
            </div>
          ) : (
            <form
              className="mt-3 space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                answer.run({ action: "accept", values });
              }}
            >
              {question.fields.map((field) => (
                <QuestionField
                  key={field.name}
                  field={field}
                  value={values[field.name]}
                  disabled={answer.pending}
                  onChange={(value) => setValues((now) => ({ ...now, [field.name]: value }))}
                />
              ))}
              <ChatCardActions className="mt-0">
                <Button type="submit" disabled={answer.pending}>
                  <Trans>Accept</Trans>
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={answer.pending}
                  onClick={() => answer.run({ action: "decline" })}
                >
                  <Trans>Decline</Trans>
                </Button>
              </ChatCardActions>
            </form>
          )}
          {answer.error ? (
            <Notice tone="error">{errorText(answer.error, t`Could not submit this answer`)}</Notice>
          ) : null}
        </>
      ) : status === "pending" ? null : (
        <ChatCardStatus checked={receipt === "approved"}>
          {receipt === "approved"
            ? t`Approved`
            : receipt === "answered"
              ? t`Answered`
              : receipt === "declined"
                ? t`Declined`
                : t`Expired`}
        </ChatCardStatus>
      )}
    </ChatCard>
  );
}

/** A date-time as the browser's local picker shows it; a default with an offset shows too. */
export function localDateTime(value: string | boolean | undefined): string {
  if (typeof value !== "string" || value === "") return "";
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return value;
  // Read in local parts, never by shifting the instant: a date at the edge of the range must
  // show as empty, not throw while the chat renders.
  const time = new Date(value);
  const year = time.getFullYear();
  if (Number.isNaN(year) || year < 1 || year > 9999) return "";
  const two = (part: number) => String(part).padStart(2, "0");
  return `${String(year).padStart(4, "0")}-${two(time.getMonth() + 1)}-${two(time.getDate())}T${two(time.getHours())}:${two(time.getMinutes())}`;
}
