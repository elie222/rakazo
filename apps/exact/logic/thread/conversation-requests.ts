import type { MessageBlock, ThreadMessage } from "@rakazo/contracts";
import { AGENT_IMPORT_ASK_ACTION_ID, BOT_INSTRUCTIONS_MAX_LENGTH } from "@rakazo/contracts";
import { receiptItems } from "@rakazo/core/action-approval";
import { isQuestionAskBlock, isSecretAskBlock } from "@rakazo/core/thread-cards";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { Refusal, reply, rethrowBake, rpc } from "../api/client.ts";
import { SUBMIT, secretAnswer, secretRefusal } from "./ask-forms.ts";
import { askRow } from "./ask-rows.ts";
import { draftAnswer } from "./card-actions.ts";
import { DISCARD, draftRow, SEND } from "./card-rows.ts";
import { blankRow, blockRowId } from "./thread-rows.ts";

type AskBlock = Extract<MessageBlock, { kind: "ask" }>;
type Request = Result<"conversationRequests">["requests"][number];

const EDIT = "edit-instructions";
const APPLY = "apply-instructions";

function waitingRequests(messages: ThreadMessage[]) {
  return messages.flatMap((message) => {
    if (!message.runId) return [];
    // The answer RPC names a message and resolves its first unanswered ask.
    const index = message.blocks.findIndex(
      (block) => block.kind === "ask" && block.status !== "answered",
    );
    const block = message.blocks[index];
    return block?.kind === "ask" && !block.expired
      ? [{ id: blockRowId(message.id, index), messageId: message.id, runId: message.runId, block }]
      : [];
  });
}

function receiptDetail(receipt: NonNullable<AskBlock["receipt"]>): string {
  return [
    ...receiptItems(receipt.items, ["Total", "On the button"]).map(
      ({ name, amount }) => `${name} · ${amount}`,
    ),
    receipt.more ? `${receipt.more.count}${receipt.more.atLeast ? "+" : ""} more` : "",
    receipt.total ? `Total · ${receipt.total}` : "",
    receipt.amount
      ? `${receipt.amountSource === "button" ? "On the button" : "Total"} · ${receipt.amount}`
      : "",
    receipt.button ? `Button “${receipt.button}” · Unverified page text` : "Unverified page text",
  ]
    .filter(Boolean)
    .join("\n");
}

function requestCard(id: string, block: AskBlock): Request {
  const draft = draftRow(block, true);
  if (draft)
    return {
      canEdit: false,
      instructions: "",
      instructionsLimit: BOT_INSTRUCTIONS_MAX_LENGTH,
      card: { ...blankRow(id, draft.kind, 0), ...draft },
    };
  const display = askRow(block, true, true, false);
  const instructionActions = block.instructionUpdate ? block.actions : undefined;
  const options = display.options
    .filter(({ id }) => id !== AGENT_IMPORT_ASK_ACTION_ID)
    .map((option) => ({
      ...option,
      label:
        instructionActions?.find(({ id }) => id === option.id)?.label ??
        (block.routineUpdate && option.id === "always"
          ? "Always allow routine updates"
          : option.label),
    }));
  const instructions = block.instructionUpdate?.after ?? "";
  const canEdit = Boolean(block.instructionUpdate && options.some(({ id }) => id === "allow"));
  const canReply = isQuestionAskBlock(block) && !block.actions?.length;
  return {
    canEdit,
    instructions,
    instructionsLimit: BOT_INSTRUCTIONS_MAX_LENGTH,
    card: {
      ...blankRow(id, "ask", 0),
      ...display,
      detail: block.receipt
        ? receiptDetail(block.receipt)
        : [display.detail, instructions].filter(Boolean).join("\n\n"),
      code: block.receipt || block.instructionUpdate ? false : display.code,
      options: canEdit
        ? [{ id: EDIT, label: "Edit", letter: "", chosen: false }, ...options]
        : canReply
          ? [{ id: SUBMIT, label: "Send", letter: "", chosen: false }]
          : options,
      fields: canReply
        ? [
            {
              key: "reply",
              label: "Reply",
              kind: "text",
              value: "",
              required: true,
              choices: [],
              description: "",
            },
          ]
        : display.fields,
    },
  };
}

function readRequests(store: Store, spaceId: string, externalConversationId: string) {
  if (!spaceId) throw new Refusal("This conversation isn't available.");
  return rpc(store, "externalConversations/asks", { externalConversationId }, { space: spaceId });
}

export const conversationRequestSources: Pick<
  Sources,
  "conversationRequests" | "answerConversationRequest"
> = {
  conversationRequests: async ([spaceId, externalConversationId], store) => {
    const { title, messages } = await readRequests(store, spaceId, externalConversationId);
    return {
      title,
      requests: waitingRequests(messages).map(({ id, block }) => requestCard(id, block)),
    };
  },

  answerConversationRequest: ([spaceId, externalConversationId, rowId, optionId, values], store) =>
    reply(async () => {
      const { messages } = await readRequests(store, spaceId, externalConversationId);
      const request = waitingRequests(messages).find(({ id }) => rowId === id);
      if (!request) throw new Refusal("This request is no longer waiting for an answer.");
      const { messageId, runId, block } = request;
      const view = requestCard(rowId, block);
      const target = { externalConversationId, messageId, runId };
      const send = (answer: string) =>
        rpc(store, "externalConversations/answer", { ...target, answer }, { space: spaceId });
      if (optionId === APPLY && view.canEdit) {
        const instructions = values[0] ?? "";
        if (instructions.length > BOT_INSTRUCTIONS_MAX_LENGTH)
          throw new Refusal("Check the instructions and try again.");
        await send(JSON.stringify({ instructions }));
        return;
      }
      if (block.outgoingDraft) {
        if (view.card.state !== "open" || (optionId !== SEND && optionId !== DISCARD))
          throw new Refusal("This draft is no longer waiting for a decision.");
        await send(draftAnswer(block, optionId, values));
        return;
      }
      if (optionId === EDIT || !view.card.options.some(({ id }) => id === optionId))
        throw new Refusal("This option is no longer available.");
      if (isSecretAskBlock(block)) {
        try {
          await rpc(
            store,
            "externalConversations/answer",
            {
              ...target,
              ...secretAnswer(block, optionId, values),
            },
            { space: spaceId },
          );
        } catch (error) {
          rethrowBake(error);
          throw secretRefusal(error);
        }
      } else {
        const answer =
          isQuestionAskBlock(block) && !block.actions?.length ? values[0]?.trim() : optionId;
        if (!answer) throw new Refusal("Enter a reply.");
        await send(answer);
      }
    }),
};
