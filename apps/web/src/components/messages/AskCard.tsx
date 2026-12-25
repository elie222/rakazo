import { ph, t } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { AskStep } from "@rakazo/chat-ui/question-card";
import { useAskDraft, useQuestionCard } from "@rakazo/chat-ui/question-card";
import { majorityDirection } from "@rakazo/chat-ui/text-direction";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type {
  AskQuestion,
  AskReceipt,
  CardAnswer,
  LoginFieldInput,
  ThreadMessage,
} from "@rakazo/contracts";
import {
  AGENT_IMPORT_ASK_ACTION_ID,
  ALLOW_ANY_SITE_ANSWER,
  BOT_INSTRUCTIONS_MAX_LENGTH,
} from "@rakazo/contracts";
import {
  approvalMenuAnswers,
  askDetailIsMarkdown,
  askOptionLetter,
  emailApprovalContent,
  inlineCustomAskAnswer,
  isApprovalAccepted,
  isApprovalAskBlock,
  isQuestionAskBlock,
  isSecretAskBlock,
  isSettledApprovalBlock,
  receiptItems,
  resolveAskChoice,
  selectedAskActionLabel,
  settledApprovalTitle,
  toggleAskChoice,
} from "@rakazo/core";
import { allowEverySiteLabel, alwaysAllowActionLabel } from "@rakazo/i18n/approval-action";
import { routineApprovalActionLabel } from "@rakazo/i18n/routine-approval";
import {
  Button,
  Checkbox,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  Label,
  Spinner,
  Textarea,
} from "@rakazo/ui-web";
import { ArrowUp, Check, ChevronRight, MoreHorizontal, X } from "lucide-react";
import { Suspense, useEffect, useRef, useState } from "react";
import { readComposerDraft, writeComposerDraft } from "../../lib/composer/composer-draft";
import { lazyComponent } from "../../lib/platform/preload-recovery";
import type { RpcClient } from "../../lib/query/rpc";
import { rpc as selectedSpaceRpc } from "../../lib/query/rpc";
import { errorText } from "../../lib/query/user-error";
import { isComposingKey } from "../../pages/shell/shell-shortcuts";
import { BuiCard } from "../ai/primitives";
import { ErrorBoundary, SectionLoadFailed } from "../ErrorBoundary";
import { AnsweredQuestions } from "./AnsweredQuestions";
import { ChatCard } from "./ChatCard";
import { ChatCardStatus } from "./ChatCardStatus";
import { OptionRow } from "./OptionRow";
import { RoutineApprovalDetail } from "./RoutineApprovalDetail";

const SecretAskCard = lazyComponent(() =>
  import("./SecretAskCard").then((module) => module.SecretAskCard),
);

export type AskBlock = Extract<ThreadMessage["blocks"][number], { kind: "ask" }>;

function ReceiptRow({
  name,
  amount,
  className,
}: {
  name: string;
  amount: string;
  className?: string;
}) {
  return (
    <li className={`flex items-baseline justify-between gap-4 ${className ?? ""}`}>
      <span className="min-w-0 break-words">{name}</span>
      <span className="shrink-0 tabular-nums">{amount}</span>
    </li>
  );
}

/** A payment's order as the page shows it: its lines, then what is paid, then where it came from. */
function AskReceiptView({ receipt }: { receipt: AskReceipt }) {
  const { button, more, amount, total } = receipt;
  const items = receiptItems(receipt.items, [t`Total`, t`On the button`]);
  const count = more ? `${more.count}${more.atLeast ? "+" : ""}` : "";
  const lines = items.length > 0 || more || total;
  return (
    <div data-testid="ask-receipt" className="mt-3 text-body-lg leading-[1.5] text-foreground">
      {lines ? (
        <ul className="space-y-1 border-b border-border pb-2.5">
          {items.map((item, index) => (
            // Page lines can repeat, so their place is their key.
            <ReceiptRow key={index} name={item.name} amount={item.amount} />
          ))}
          {more ? <li className="text-muted-foreground">{t`${count} more`}</li> : null}
          {total ? <ReceiptRow name={t`Total`} amount={total} /> : null}
        </ul>
      ) : null}
      {amount ? (
        <ul className={lines ? "pt-2.5" : undefined}>
          <ReceiptRow
            className="font-medium"
            name={receipt.amountSource === "button" ? t`On the button` : t`Total`}
            amount={amount}
          />
        </ul>
      ) : null}
      <p className="mt-2.5 text-body-sm leading-[1.45] text-muted-foreground">
        {button
          ? t`Button “${button}” · read from the page, not checked`
          : t`Read from the page, not checked`}
      </p>
    </div>
  );
}

function formatAnsweredState(
  answer: string | undefined,
  approval: boolean,
  outcome?: "created" | "cancelled",
  actions?: AskBlock["actions"],
): string {
  if (!answer) return t`Answered`;
  if (!approval) return answer === "approved" ? t`Sent` : selectedAskActionLabel(answer, actions);
  if (outcome === "created") return t`Created`;
  if (outcome === "cancelled") return t`Cancelled`;
  if (answer === "allow" && appliesNow(actions)) return t`Approved`;
  if (answer === "allow") return allowsSpace(actions) ? t`Allowed in this space` : t`Allowed once`;
  if (answer === "always" || answer === ALLOW_ANY_SITE_ANSWER) return t`Always allowed`;
  if (answer === "deny") return t`Denied`;
  return t`Answered: ${answer}`;
}

/**
 * The server's labels on the user's-computer approval, whose "allow" covers the whole space. Cards
 * from before it covered the space carry the older label.
 */
const ALLOW_IN_SPACE = new Set(["Allow in this space", "Allow for this chat"]);

/** Approving asks the bot to make the change itself, as a suggested rule or another bot's instructions. */
function appliesNow(actions: AskBlock["actions"]): boolean {
  return actions?.some((action) => action.id === "allow" && action.label === "Apply now") ?? false;
}

function allowsSpace(actions: AskBlock["actions"]): boolean {
  return actions?.some((action) => ALLOW_IN_SPACE.has(action.label)) ?? false;
}

function approvalActionLabel(
  id: string,
  fallback: string,
  outcome?: "created" | "cancelled",
  site?: string,
): string {
  if (outcome === "created") return t`Create space`;
  if (outcome === "cancelled") return t`Cancel`;
  if (id === "allow" && ALLOW_IN_SPACE.has(fallback)) return t`Allow in this space`;
  // The server's label when approving makes the change itself, as replacing another bot's instructions.
  if (id === "allow" && fallback === "Apply now") return t`Apply now`;
  if (id === "allow") return t`Allow once`;
  if (id === "always") return alwaysAllowActionLabel(fallback, site);
  if (id === ALLOW_ANY_SITE_ANSWER) return allowEverySiteLabel();
  if (id === "deny") return t`Deny`;
  return fallback;
}

type OneAnswer = Exclude<CardAnswer["answer"], { answers: unknown }>;

export type AskCardProps = {
  block: AskBlock;
  /** Names a card's unsent answers on this device; without it they last as long as the card. */
  draftKey?: string;
  canAnswer: boolean;
  /** Nobody can answer the card any more. */
  closed?: boolean;
  answerIsSeparate?: boolean;
  canDismiss: boolean;
  /** A login card answers with its fields and an empty `text`; `remember` false uses it once. */
  onAnswer: (
    text: CardAnswer["answer"],
    fields?: LoginFieldInput[],
    remember?: false,
  ) => Promise<void>;
  /** Turns down a secret request without a value. */
  onDismiss: () => Promise<void>;
  /** The chat's space; Undo goes there even if another tab selects a different space. */
  rpc?: RpcClient;
  /** Opens the agent import, for the option a first bot's opening question offers. */
  onOpenAgentImport?: () => void;
  /** Opens the approval settings, offered in an approval card's menu. */
  onOpenApprovalSettings?: () => void;
};

/** A question, approval or protected-input request from the bot. */
export function AskCard(props: AskCardProps) {
  return isSecretAskBlock(props.block) ? (
    <ErrorBoundary fallback={<SectionLoadFailed />}>
      <Suspense fallback={<Spinner />}>
        <SecretAskCard {...props} />
      </Suspense>
    </ErrorBoundary>
  ) : props.block.questions ? (
    <QuestionSteps {...props} questions={props.block.questions} />
  ) : (
    <PromptAskCard {...props} />
  );
}

/** Several questions on one card: one at a time, then all their answers together. */
function QuestionSteps({ questions, ...props }: AskCardProps & { questions: AskQuestion[] }) {
  const { t } = useLingui();
  const { block, draftKey = "", canAnswer, onAnswer } = props;
  const card = useQuestionCard(
    block,
    questions,
    {
      read: () => readComposerDraft(draftKey),
      write: (draft) => writeComposerDraft(draftKey, draft),
    },
    onAnswer,
  );
  const { answers, question, step, turn } = card;
  const shown = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    if (!turn) return;
    shown.current?.focus({ preventScroll: true });
    // The whole card if it fits, and always the start of the question.
    shown.current?.scrollIntoView?.({ block: "nearest" });
    shown.current?.querySelector("p")?.scrollIntoView?.({ block: "nearest" });
  }, [turn]);
  if (answers) return <AnsweredQuestions block={block} questions={questions} answers={answers} />;
  // Closed or answered by typing, it is the plain card with every question in its text.
  if (block.status === "answered" || !canAnswer) return <PromptAskCard {...props} />;
  const position = t`${ph({ picked: step + 1 })} of ${ph({ total: questions.length })}`;
  return (
    <fieldset
      ref={shown}
      tabIndex={-1}
      aria-label={question.text}
      onClickCapture={(event) => {
        if (!card.justMoved()) return;
        // Also keeps the browser from flipping a checkbox that stays as it was.
        event.preventDefault();
        event.stopPropagation();
      }}
      className="min-w-0 max-w-full outline-none"
    >
      <PromptAskCard
        {...props}
        key={turn}
        block={question}
        onAnswer={card.answer}
        step={{ ...card, position }}
      />
    </fieldset>
  );
}

function PromptAskCard({
  block,
  canAnswer,
  closed,
  answerIsSeparate,
  onAnswer,
  rpc = selectedSpaceRpc,
  onOpenAgentImport,
  onOpenApprovalSettings,
  step,
}: AskCardProps & { step?: AskStep & { position: string } }) {
  const { t } = useLingui();
  const controls = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const email = block.emailEnvelope ? emailApprovalContent(block.detail ?? "", expanded) : null;
  const [editing, setEditing] = useState(false);
  const [answer, setAnswer] = useState(block.instructionUpdate?.after ?? "");
  const { picked, customOpen, customDraft, skipped, selection, typing, change, pickOne } =
    useAskDraft(step);
  const [acceptedAnswer, setAcceptedAnswer] = useState<OneAnswer>();
  const [undone, setUndone] = useState(false);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const submitting = pendingAction !== null;
  const answered = block.status === "answered" || acceptedAnswer !== undefined;
  const result =
    block.status === "answered" ? (block.selectedIds ? block : block.answer) : acceptedAnswer;
  const otherAnswer = typeof result === "object" ? result.otherAnswer : undefined;
  const displayedAnswer = typeof result === "string" ? result : undefined;
  const approvalActions = isApprovalAskBlock(block) ? block.actions : undefined;
  // The import option opens the importer instead of answering, so it has no place once answered
  // or inside a multi-select checkbox card.
  const askActions = block.actions?.filter(
    (action) =>
      action.id !== AGENT_IMPORT_ASK_ACTION_ID ||
      (!block.multiple && onOpenAgentImport && block.status !== "answered"),
  );
  const displayActions = block.instructionUpdate
    ? askActions?.flatMap((action) =>
        action.id === "allow" ? [action, { id: "edit", label: t`Edit` }] : [action],
      )
    : askActions;
  const optionQuestion =
    !approvalActions && !block.instructionUpdate && Boolean(askActions?.length);
  const multiple = optionQuestion && block.multiple;
  const chosenOption =
    answered && displayedAnswer ? resolveAskChoice(displayedAnswer, askActions) : undefined;
  const selectedIds =
    typeof result === "object" ? result.selectedIds : chosenOption ? [chosenOption.id] : undefined;
  const customAnswer =
    optionQuestion && answered && !selectedIds
      ? inlineCustomAskAnswer(displayedAnswer, askActions, answerIsSeparate)
      : undefined;
  const optionsClosed = answered || !canAnswer;
  // An answered question keeps only the chosen option (or inline custom answer); one closed without
  // a choice (answered in the chat, expired, no longer answerable) keeps every option, dimmed.
  const shownOptions = selectedIds
    ? askActions?.filter((action) => selectedIds.includes(action.id))
    : customAnswer
      ? []
      : askActions;
  const customLetter = askOptionLetter(askActions?.length ?? 0);
  // Typed replies already have their own message; the question must not repeat them.
  const typedAnswer =
    answered &&
    !optionQuestion &&
    !approvalActions &&
    !block.instructionUpdate &&
    displayedAnswer !== "approved"
      ? displayedAnswer
      : undefined;
  async function submitAnswer(value: OneAnswer) {
    const submitValue = typeof value === "string" ? value.trim() : value;
    if (submitting || !submitValue) return;
    setPendingAction(typeof submitValue === "string" ? submitValue : "");
    setError(null);
    try {
      await onAnswer(submitValue);
      if (!step) setAcceptedAnswer(submitValue);
    } catch (err) {
      setError(errorText(err, t`Could not submit this answer`));
    } finally {
      setPendingAction(null);
    }
  }

  const { instructionUpdate, settingsUpdate, routineUpdate } = block;
  const menuAnswers = approvalMenuAnswers(block);
  const standing = menuAnswers.map((id) => ({
    id,
    label: displayActions?.find((action) => action.id === id)?.label ?? "",
  }));
  const openApprovalSettings = approvalActions ? onOpenApprovalSettings : undefined;
  const inlineActions = displayActions?.filter((action) => !menuAnswers.includes(action.id));
  const showMenu =
    canAnswer &&
    !answered &&
    Boolean(inlineActions?.length) &&
    (standing.length > 0 || Boolean(openApprovalSettings));
  const undo = instructionUpdate?.undoVersionId
    ? {
        label: t`Instructions updated`,
        run: () =>
          rpc.bots.restoreInstructions({
            botId: instructionUpdate.botId,
            versionId: instructionUpdate.undoVersionId!,
            expectedInstructions: instructionUpdate.after,
            undo: true,
          }),
      }
    : settingsUpdate
      ? {
          label: t`Settings updated`,
          run: () =>
            rpc.bots.update({
              botId: settingsUpdate.botId,
              ...settingsUpdate.before,
              expectedSettings: settingsUpdate.after,
            }),
        }
      : undefined;
  if (undo)
    return (
      <BuiCard className="px-5 py-4">
        <div className="flex items-center gap-2 text-body">
          {undo.label}
          <Button
            variant="link"
            disabled={undone || submitting}
            onClick={async () => {
              setPendingAction("undo");
              setError(null);
              try {
                await undo.run();
                setUndone(true);
              } catch (err) {
                setError(errorText(err));
              } finally {
                setPendingAction(null);
              }
            }}
          >
            {undone ? <Trans>Restored</Trans> : <Trans>Undo</Trans>}
          </Button>
          {error ? (
            <span role="alert" className="text-destructive">
              {error}
            </span>
          ) : null}
        </div>
      </BuiCard>
    );

  const detailDirection =
    block.detailFormat === "code" ? "ltr" : majorityDirection(block.detail ?? "");
  if (isSettledApprovalBlock(block, answered)) {
    const accepted = isApprovalAccepted(block, displayedAnswer);
    const statusLabel = block.expired
      ? t`Expired`
      : formatAnsweredState(
          displayedAnswer,
          true,
          approvalActions?.find((action) => action.id === displayedAnswer)?.outcome,
          askActions,
        );
    const title = settledApprovalTitle(block.text);
    const icon = accepted ? (
      <Check aria-hidden className="size-3.5 shrink-0" />
    ) : (
      <X aria-hidden className="size-3.5 shrink-0" />
    );
    if (!block.detail) {
      return (
        <div
          data-testid="settled-approval"
          className="flex min-h-7 max-w-lg flex-wrap items-center gap-x-2 gap-y-0.5 py-0.5 text-body-sm text-muted-foreground"
        >
          {icon}
          <span className="min-w-0 break-words font-medium text-muted-foreground">{title}</span>
          <span className="shrink-0 text-muted-foreground">{statusLabel}</span>
        </div>
      );
    }
    return (
      <Collapsible data-testid="settled-approval" className="max-w-lg">
        <CollapsibleTrigger className="group flex min-h-7 max-w-full cursor-pointer items-center gap-2 rounded-md py-0.5 pe-1.5 text-start text-body-sm text-muted-foreground outline-none transition-colors duration-150 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background">
          <ChevronRight
            aria-hidden
            size={14}
            strokeWidth={1.8}
            className="shrink-0 transition-transform duration-150 group-data-panel-open:rotate-90 motion-reduce:transition-none"
          />
          {icon}
          <span className="min-w-0 truncate font-medium group-data-panel-open:overflow-visible group-data-panel-open:whitespace-normal">
            {title}
          </span>
          <span className="shrink-0 text-muted-foreground">{statusLabel}</span>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <pre
            data-testid="ask-detail"
            dir={detailDirection}
            className={
              block.detailFormat === "text"
                ? "ms-5 mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-words border-s border-border py-1 ps-3 font-sans text-body-sm leading-[1.5] text-muted-foreground"
                : "ms-5 mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-all border-s border-border py-1 ps-3 font-mono text-body-sm leading-[1.5] text-muted-foreground"
            }
          >
            {block.detail}
          </pre>
        </CollapsibleContent>
      </Collapsible>
    );
  }

  const detailLines =
    block.detail && block.site && !block.detailFormat && !block.instructionUpdate
      ? block.detail.split("\n")
      : undefined;
  const collapsibleDetail =
    detailLines && detailLines.length > 1 && /^(?:[A-Z]+\s+)?https?:\/\//.test(detailLines[0]!)
      ? { lead: detailLines[0]!, rest: detailLines.slice(1).join("\n") }
      : undefined;
  const compactDetail =
    Boolean(block.detail) &&
    !collapsibleDetail &&
    block.detailFormat !== "text" &&
    !block.instructionUpdate &&
    !block.detail!.includes("\n") &&
    block.detail!.length <= 240;

  return (
    <ChatCard
      data-testid={
        routineUpdate
          ? "routine-approval-card"
          : block.instructionUpdate
            ? "instruction-approval-card"
            : isQuestionAskBlock(block)
              ? "question-card"
              : undefined
      }
      size={routineUpdate ? "md" : approvalActions && !block.instructionUpdate ? "lg" : "xl"}
      className="@container"
    >
      {step ? (
        <p className="mb-1 text-body-sm text-muted-foreground tabular-nums">{step.position}</p>
      ) : null}
      <div className="flex items-start gap-2">
        <div
          className={cn(
            "min-w-0 flex-1 text-body-lg leading-[1.5] text-foreground",
            routineUpdate && "font-semibold",
            optionQuestion && !answered && !canAnswer && "text-foreground/55",
          )}
        >
          {block.emailEnvelope ? (
            <span className="font-medium">
              <Trans>Send email?</Trans>
            </span>
          ) : block.instructionUpdate ? (
            <Trans>Update instructions?</Trans>
          ) : (
            <ChatMarkdown>{block.text}</ChatMarkdown>
          )}
        </div>
        {showMenu ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              aria-label={
                standing.some((action) => action.id === pendingAction)
                  ? t`Sending…`
                  : t`More approval options`
              }
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="-me-2 -mt-0.5 shrink-0"
                  disabled={submitting}
                />
              }
            >
              <MoreHorizontal aria-hidden />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {standing.map((action) => (
                <DropdownMenuItem key={action.id} onClick={() => void submitAnswer(action.id)}>
                  {(routineUpdate && routineApprovalActionLabel(action.id)) ||
                    approvalActionLabel(action.id, action.label, undefined, block.site)}
                </DropdownMenuItem>
              ))}
              {openApprovalSettings ? (
                <DropdownMenuItem onClick={openApprovalSettings}>
                  <Trans>Approval settings…</Trans>
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>
      {block.emailEnvelope ? (
        <div className="mt-2 space-y-2 text-body-lg">
          <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
            {(["to", "cc"] as const).map((field) =>
              block.emailEnvelope?.[field].length ? (
                <div className="contents" key={field}>
                  <span className="text-muted-foreground">{field === "to" ? t`To` : t`Cc`}</span>
                  <div>
                    {block.emailEnvelope[field].map((address, index) => (
                      <div key={`${address}-${index}`} className="break-all">
                        {address}
                        {block.emailRecipients?.includes(address) ? (
                          <span className="ms-2 text-muted-foreground">
                            <Trans>New</Trans>
                          </span>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </div>
              ) : null,
            )}
          </div>
          <div className="mt-3 space-y-2 border-t border-border pt-3">
            {email?.subject ? (
              <div dir="auto" className="break-words font-medium">
                {email.subject}
              </div>
            ) : null}
            <div dir="auto" className="whitespace-pre-wrap break-words leading-relaxed">
              {email?.body}
            </div>
            {email?.long ? (
              <Button
                variant="link"
                size="sm"
                className="px-0"
                aria-expanded={expanded}
                onClick={() => setExpanded(!expanded)}
              >
                {expanded ? t`Show less` : t`Show more`}
              </Button>
            ) : null}
          </div>
        </div>
      ) : routineUpdate ? (
        <RoutineApprovalDetail review={routineUpdate} />
      ) : block.receipt ? (
        <AskReceiptView receipt={block.receipt} />
      ) : collapsibleDetail ? (
        <div data-testid="ask-detail" className="mt-1.5 space-y-1.5">
          <div className="break-all font-mono text-body-sm leading-[1.5] text-muted-foreground">
            {collapsibleDetail.lead}
          </div>
          <Collapsible>
            <CollapsibleTrigger className="group flex min-h-6 w-fit cursor-pointer items-center gap-1 rounded-md py-0.5 pe-1.5 text-label font-medium text-muted-foreground outline-none transition-colors duration-150 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background">
              <ChevronRight
                aria-hidden
                size={13}
                strokeWidth={1.8}
                className="shrink-0 transition-transform duration-150 group-data-panel-open:rotate-90 motion-reduce:transition-none"
              />
              <Trans>Details</Trans>
            </CollapsibleTrigger>
            <CollapsibleContent>
              <pre
                dir={majorityDirection(collapsibleDetail.rest)}
                className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-words border-s border-border py-1 ps-3 font-mono text-body-sm leading-[1.5] text-muted-foreground"
              >
                {collapsibleDetail.rest}
              </pre>
            </CollapsibleContent>
          </Collapsible>
        </div>
      ) : block.detail ? (
        askDetailIsMarkdown(block) ? (
          <div
            data-testid="ask-detail"
            dir={detailDirection}
            className="mt-3 max-h-72 overflow-auto break-words text-body-lg leading-[1.5] text-foreground"
          >
            <ChatMarkdown>{block.detail}</ChatMarkdown>
          </div>
        ) : (
          <pre
            data-testid="ask-detail"
            dir={detailDirection}
            className={
              block.detailFormat === "text"
                ? "mt-3 max-h-72 overflow-auto whitespace-pre-wrap break-words font-sans text-body-lg leading-[1.5] text-foreground"
                : compactDetail
                  ? "mt-1.5 max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono text-body-sm leading-[1.5] text-muted-foreground"
                  : "mt-2.5 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border/60 bg-background/50 px-3 py-2 font-mono text-body-sm leading-[1.55] text-foreground/90"
            }
          >
            {block.detail}
          </pre>
        )
      ) : null}
      {block.instructionUpdate && editing && canAnswer && !answered ? (
        <form
          className="mt-3 space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            void submitAnswer(JSON.stringify({ instructions: answer }));
          }}
        >
          <Textarea
            aria-label={t`Instructions`}
            maxLength={BOT_INSTRUCTIONS_MAX_LENGTH}
            value={answer}
            onChange={(event) => setAnswer(event.target.value)}
          />
          <Button type="submit" disabled={submitting}>
            <Trans>Apply</Trans>
          </Button>
          <Button type="button" variant="outline" onClick={() => setEditing(false)}>
            <Trans>Cancel</Trans>
          </Button>
        </form>
      ) : optionQuestion ? (
        <div className="mt-2.5 space-y-0.5">
          {shownOptions?.map((action) =>
            multiple ? (
              <AskCheckbox
                key={action.id}
                label={action.label}
                checked={(optionsClosed ? selectedIds : picked)?.includes(action.id) ?? false}
                disabled={optionsClosed || submitting}
                dimmed={optionsClosed && !selectedIds}
                onChange={() => change({ picked: toggleAskChoice(picked, action.id) })}
              />
            ) : (
              <OptionRow
                key={action.id}
                letter={askOptionLetter(askActions?.indexOf(action) ?? 0)}
                selected={(answered ? (selectedIds ?? []) : step && picked)?.includes(action.id)}
                dimmed={optionsClosed && !selectedIds}
                disabled={optionsClosed || submitting}
                onClick={() =>
                  action.id === AGENT_IMPORT_ASK_ACTION_ID
                    ? onOpenAgentImport?.()
                    : step
                      ? pickOne(action.id)
                      : void submitAnswer(action.id)
                }
              >
                {pendingAction === action.id ? (
                  <Trans>Sending…</Trans>
                ) : action.id === AGENT_IMPORT_ASK_ACTION_ID ? (
                  <Trans>Move from another assistant</Trans>
                ) : (
                  action.label
                )}
                {selectedIds ? (
                  <span className="sr-only">
                    <Trans>Your answer</Trans>
                  </span>
                ) : null}
              </OptionRow>
            ),
          )}
          {otherAnswer ? (
            <AskCheckbox checked disabled label={otherAnswer} />
          ) : (multiple || step) && !optionsClosed ? (
            <>
              {multiple ? (
                <AskCheckbox
                  label={t`Something else`}
                  checked={customOpen}
                  disabled={submitting}
                  onChange={(customOpen) => change({ customOpen })}
                />
              ) : (
                <OptionRow
                  letter={customLetter}
                  selected={customOpen}
                  disabled={submitting}
                  onClick={() => pickOne()}
                >
                  <Trans>Something else</Trans>
                </OptionRow>
              )}
              {customOpen ? (
                <Input
                  autoFocus={typing}
                  onFocus={() => controls.current?.scrollIntoView?.({ block: "nearest" })}
                  aria-label={t`Your answer`}
                  placeholder={t`Your answer`}
                  disabled={submitting}
                  value={customDraft}
                  onChange={(event) => change({ customDraft: event.target.value })}
                  onKeyDown={(event) => {
                    if (isComposingKey(event.nativeEvent)) return;
                    if (event.key === "Enter" && selection && !submitting) {
                      event.preventDefault();
                      void submitAnswer(selection);
                    } else if (event.key === "Escape") {
                      change({ customOpen: false, customDraft: "" });
                    }
                  }}
                />
              ) : null}
              <Button
                className="mt-2 w-full"
                disabled={submitting || !selection}
                onClick={() => selection && void submitAnswer(selection)}
              >
                {submitting ? t`Sending…` : step && !step.last ? t`Next` : t`Send`}
              </Button>
              {step ? (
                <div ref={controls} className="mt-3.5 flex scroll-mb-4 items-center gap-2">
                  {step.back ? (
                    <Button
                      variant="ghost"
                      className="-ms-2.5"
                      disabled={submitting}
                      onClick={step.back}
                    >
                      <Trans>Back</Trans>
                    </Button>
                  ) : null}
                  <Button
                    variant="ghost"
                    className="ms-auto"
                    disabled={submitting || skipped}
                    onClick={step.skip}
                  >
                    {skipped ? <Trans>Skipped</Trans> : <Trans>Skip</Trans>}
                  </Button>
                </div>
              ) : null}
            </>
          ) : customAnswer ? (
            multiple ? (
              <AskCheckbox checked disabled label={customAnswer} />
            ) : (
              <OptionRow letter={customLetter} selected disabled onClick={() => undefined}>
                {customAnswer}
                <span className="sr-only">
                  <Trans>Your answer</Trans>
                </span>
              </OptionRow>
            )
          ) : !optionsClosed ? (
            customOpen ? (
              <form
                className="-mx-2 flex w-[calc(100%+1rem)] items-center gap-3 rounded-lg bg-accent/50 px-2 py-1.5"
                onSubmit={(event) => {
                  event.preventDefault();
                  void submitAnswer(customDraft);
                }}
              >
                <span
                  aria-hidden
                  className="grid size-7 shrink-0 place-items-center rounded-md border border-border bg-muted text-body-sm text-muted-foreground"
                >
                  {customLetter}
                </span>
                <Input
                  autoFocus
                  size="sm"
                  aria-label={t`Something else`}
                  placeholder={t`Something else`}
                  value={customDraft}
                  disabled={submitting}
                  onChange={(event) => change({ customDraft: event.target.value })}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") change({ customOpen: false, customDraft: "" });
                  }}
                  onBlur={() => {
                    if (!customDraft.trim() && !submitting) change({ customOpen: false });
                  }}
                  className="flex-1 border-transparent bg-transparent px-0 text-body-lg shadow-none focus-visible:border-transparent focus-visible:ring-0 dark:bg-transparent md:text-body-lg"
                />
                <Button
                  type="submit"
                  size="icon-xs"
                  aria-label={t`Send`}
                  disabled={submitting || !customDraft.trim()}
                >
                  <ArrowUp className="size-3.5" />
                </Button>
              </form>
            ) : (
              <OptionRow
                letter={customLetter}
                disabled={submitting}
                onClick={() => change({ customOpen: true })}
              >
                <span className="text-muted-foreground">
                  <Trans>Something else</Trans>
                </span>
              </OptionRow>
            )
          ) : null}
          {optionsClosed && !selectedIds && !customAnswer ? (
            <span className="sr-only">
              {block.expired ? t`Expired` : answered ? t`Answered` : t`Dismissed`}
            </span>
          ) : null}
        </div>
      ) : typedAnswer ? (
        answerIsSeparate ? null : (
          <blockquote
            data-testid="ask-answer"
            dir={majorityDirection(typedAnswer)}
            className="mt-3 whitespace-pre-wrap break-words border-s-2 border-border ps-3 text-body-lg leading-[1.5] text-muted-foreground"
          >
            {typedAnswer}
          </blockquote>
        )
      ) : answered ? (
        <ChatCardStatus
          checked={
            displayedAnswer !== "deny" &&
            approvalActions?.find((action) => action.id === displayedAnswer)?.outcome !==
              "cancelled"
          }
        >
          {block.expired
            ? t`Expired`
            : block.instructionUpdate
              ? displayedAnswer === "deny"
                ? t`Dismissed`
                : t`Allowed once`
              : formatAnsweredState(
                  displayedAnswer,
                  Boolean(approvalActions),
                  approvalActions?.find((action) => action.id === displayedAnswer)?.outcome,
                  askActions,
                )}
        </ChatCardStatus>
      ) : !canAnswer ? (
        block.questions && !closed ? null : (
          <ChatCardStatus>
            <Trans>No longer active</Trans>
          </ChatCardStatus>
        )
      ) : inlineActions?.length ? (
        <div
          className={cn(
            "mt-3.5 flex gap-2",
            // A narrow card stacks an approval's answers at one width rather than wrapping them.
            approvalActions && !routineUpdate && !block.instructionUpdate && !block.emailEnvelope
              ? "flex-col @xs:flex-row @xs:flex-wrap"
              : "flex-wrap",
          )}
        >
          {inlineActions.map((action) => (
            <Button
              key={action.id}
              variant={action.id === "allow" ? "default" : "outline"}
              // Wraps long site names like the other cards' buttons.
              size={routineUpdate || block.emailEnvelope ? "sm" : undefined}
              className={
                routineUpdate
                  ? undefined
                  : "h-auto min-h-8 min-w-0 whitespace-normal py-1 text-start"
              }
              disabled={submitting}
              onClick={() =>
                action.id === "edit" && block.instructionUpdate
                  ? setEditing(true)
                  : void submitAnswer(action.id)
              }
            >
              {pendingAction === action.id ? (
                <Trans>Sending…</Trans>
              ) : action.id === "edit" ? (
                action.label
              ) : block.instructionUpdate ? (
                action.id === "allow" ? (
                  t`Apply`
                ) : (
                  t`Dismiss`
                )
              ) : (
                (routineUpdate && routineApprovalActionLabel(action.id)) ||
                approvalActionLabel(action.id, action.label, action.outcome, block.site)
              )}
            </Button>
          ))}
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="mt-3 text-body-sm text-destructive">
          {error}
        </p>
      ) : null}
    </ChatCard>
  );
}

function AskCheckbox({
  label,
  checked,
  disabled,
  dimmed,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled: boolean;
  dimmed?: boolean;
  onChange?: (checked: boolean) => void;
}) {
  return (
    <Label
      className={cn(
        "-mx-2 gap-3 rounded-lg px-2 py-2.5 text-body-lg font-normal leading-normal text-foreground",
        !disabled && "cursor-pointer hover:bg-accent",
        dimmed && "text-muted-foreground",
      )}
    >
      <Checkbox
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
        className="size-5 data-disabled:opacity-100"
        aria-label={label}
      />
      <span className="min-w-0 wrap-anywhere" dir={majorityDirection(label)}>
        {label}
      </span>
    </Label>
  );
}
