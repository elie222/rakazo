import type { LoginFieldInput, RpcInput } from "@rakazo/contracts";
import { threadCardAnswer } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { MobileMessage } from "../api/mobile-types";
import { hapticSuccess } from "../native/haptics";

export type ThreadAnswerContext = {
  sideThreadId?: string;
  botId: string | undefined;
  groupId: string | undefined;
  readOnly: boolean;
  rpc: (proc: "threads/answer", body: RpcInput<"threads/answer">) => Promise<unknown>;
  isCurrentTarget: (botId: string | undefined, groupId: string | undefined) => boolean;
  isFocused: () => boolean;
  refresh: () => Promise<unknown>;
  markRead: () => void;
};

/** Sends an ask answer or dismissal; resolves once the server accepts it. */
export async function answerThreadMessage(
  {
    botId,
    sideThreadId,
    groupId,
    readOnly,
    rpc,
    isCurrentTarget,
    isFocused,
    refresh,
    markRead,
  }: ThreadAnswerContext,
  message: Pick<MobileMessage, "id" | "runId"> & Partial<Pick<MobileMessage, "blocks">>,
  answer: string,
  fields?: readonly LoginFieldInput[],
  dismiss?: boolean,
  remember?: false,
) {
  if (readOnly || (!botId && !groupId) || !message.runId) return;
  markRead();
  const card = threadCardAnswer(message, answer);
  try {
    await rpc("threads/answer", {
      ...(groupId ? { groupId } : { botId, sideThreadId }),
      ...card,
      ...(fields ? { fields: [...fields] } : {}),
      ...(remember === false ? { remember } : {}),
      ...(dismiss ? { dismiss: true as const } : {}),
    });
  } catch (error) {
    // The run may have stopped waiting while the sheet was open. Reconcile the card
    // without replaying the credentials or treating a conflict as a successful save.
    if (
      (fields || "phoneReview" in card) &&
      error instanceof Error &&
      "code" in error &&
      error.code === "CONFLICT" &&
      isCurrentTarget(botId, groupId)
    ) {
      await bestEffort("refresh thread after answer", refresh());
    }
    throw error;
  }
  // The answer is saved once the server accepts it; a failed refresh only delays the card.
  if (isCurrentTarget(botId, groupId)) {
    if (isFocused()) hapticSuccess();
    await bestEffort("refresh thread after answer", refresh());
  }
}
