import type {
  CardAnswer,
  LoginFieldInput,
  MessageReaction,
  ThreadMessage,
} from "@rakazo/contracts";
import type { FoldedTranscript } from "@rakazo/core";
import type { RpcClient } from "../../../lib/query/rpc";

export type RetryTarget = (
  | { botId: string; groupId?: never }
  | { groupId: string; botId?: never }
) & {
  runId: string;
};

export interface ComposerTranscriptProps {
  onAnswer: (
    message: ThreadMessage,
    text: CardAnswer["answer"],
    fields?: LoginFieldInput[],
    dismiss?: boolean,
    remember?: false,
  ) => Promise<void>;
  onReact: (message: ThreadMessage, reaction: MessageReaction) => Promise<void>;
  meId: string | undefined;
  rpc: RpcClient;
  followRequest: number;
  transcript?: FoldedTranscript<ThreadMessage>;
}
