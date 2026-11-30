/**
 * What a client needs to draw the cards of a transcript (questions, approvals, tool work, files, a
 * failed run) and act on its messages (copy, reply, react) the way every client does, without
 * loading the rest of core.
 */
export { canReactToThreadMessage, MESSAGE_REACTIONS } from "@rakazo/contracts";
export { answerableAskMessageIds, resolveAskChoice } from "../asks/answerable-ask.js";
export { askOptionLetter, isSecretAskBlock } from "../asks/ask-kind.js";
export { separateAskAnswers } from "../asks/ask-replies.js";
export { previewSnippet } from "../messages/markdown-plain.js";
export { projectMessageReactions } from "../messages/message-reactions.js";
export {
  channelMessageSender,
  isPageOriginReply,
  messageAuthorName,
  previewMessageText,
  replyAttachment,
  replyLabel,
  replyLineLabel,
} from "../messages/message-replies.js";
export { copyableMessageText } from "../messages/message-text.js";
export { formatFileSize } from "../primitives/format-file-size.js";
export { formatCompactDuration } from "../routines/routine-runs.js";
export { isApprovalAskBlock } from "../runs/action-approval.js";
export { normalizeRunError } from "../runs/run-error.js";
export { canRetryRun, isRunWorking } from "../runs/run-state.js";
