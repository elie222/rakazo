import type { LoginFieldInput, PasskeyAssertion, RpcInput } from "@rakazo/contracts";
import { answerWithPaymentPasskey, pendingApprovalId } from "@rakazo/contracts";
import type { MobileMessage } from "../api/mobile-types";
import { hapticSuccess } from "../native/haptics";

export type ThreadAnswerContext = {
  botId: string | undefined;
  groupId: string | undefined;
  readOnly: boolean;
  rpc: (proc: "threads/answer", body: RpcInput<"threads/answer">) => Promise<unknown>;
  /** One of the account's passkeys for allowing this payment card; null when dismissed. */
  paymentPasskey: (approvalId: string) => Promise<PasskeyAssertion | null>;
  isCurrentTarget: (botId: string | undefined, groupId: string | undefined) => boolean;
  isFocused: () => boolean;
  refresh: () => Promise<unknown>;
  markRead: () => void;
};

/** Sends an ask answer or dismissal; resolves once the server accepts it. */
export async function answerThreadMessage(
  {
    botId,
    groupId,
    readOnly,
    rpc,
    paymentPasskey,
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
  const runId = message.runId;
  await answerWithPaymentPasskey(
    (passkey) =>
      rpc("threads/answer", {
        ...(groupId ? { groupId } : { botId }),
        runId,
        messageId: message.id,
        answer,
        ...(fields ? { fields: [...fields] } : {}),
        ...(remember === false ? { remember } : {}),
        ...(dismiss ? { dismiss: true as const } : {}),
        ...(passkey ? { passkey } : {}),
      }),
    pendingApprovalId(message.blocks ?? []),
    paymentPasskey,
  );
  // The answer is saved once the server accepts it; a failed refresh only delays the card.
  if (isCurrentTarget(botId, groupId)) {
    if (isFocused()) hapticSuccess();
    await refresh().catch(() => undefined);
  }
}
