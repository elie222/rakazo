import type { MessageBlock } from "@rakazo/contracts";
import type { Prisma } from "../database/client.js";

export interface SendUserMessageInput {
  spaceId: string;
  threadId: string;
  botId: string;
  userId: string;
  /** The person who wrote the message; omitted when the sender is not a known user. */
  authorUserId?: string;
  blocks: MessageBlock[];
  prompt: string;
  trigger: "user" | "follow_up" | "webhook" | "messaging";
  clientNonce?: string;
  /** Other nonces an earlier delivery of the same message may have been stored under. */
  replayClientNonces?: string[];
  linkMessageToRun?: boolean;
  /** Internal bot sender: enforce both bots' cross-space policy in the write transaction. */
  crossSpaceSenderBotId?: string;
  /** When false, persist the user message without starting a run (team-chat transcript). */
  createRun?: boolean;
  /** When true, start a new run even if the bot is already busy (team-chat delivery). */
  allowParallelRun?: boolean;
  /** Other model groups share this delivery's nonce, claim and transaction. */
  additionalDeliveries?: Pick<SendUserMessageInput, "blocks" | "prompt" | "modelPin">[];
  /** The model for this group of inbound routines. */
  modelPin?: {
    modelProvider: string;
    modelId: string;
    thinkingLevel: string | null;
  };
  /**
   * Runs in the send's transaction once its message and run exist. Returning false rolls the
   * send back with SendClaimLostError, so a row the caller owns decides between two sends that
   * must not both happen. A replayed send has already passed its claim and skips it.
   */
  claim?: (
    tx: Prisma.TransactionClient,
    sent: { messageId: string; runId: string | null },
  ) => Promise<boolean>;
}

/** A send's claim was lost: another path already owns what it would have started. */
export class SendClaimLostError extends Error {
  override readonly name = "SendClaimLostError";
  constructor() {
    super("Another delivery already owns this message");
  }
}

export interface SendUserMessageResult {
  additionalRunIds?: string[];
  messageId: string;
  seq: number;
  taskId: string | null;
  runId: string | null;
  /** A replay of a message history retention deleted: messageId no longer exists. */
  pruned?: true;
}
