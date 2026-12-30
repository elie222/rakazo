/**
 * What a client needs to draw the cards of a transcript (questions, approvals, drafts, helpers,
 * app and server connections, bot-to-bot receipts, tool work, files and how each previews, a failed
 * run), answer its questions, act on its messages (copy, reply, react) and name a bot from its
 * composer the way every client does, without loading the rest of core.
 */

export {
  artifactPreviewKind,
  canReactToThreadMessage,
  encodeCardSecret,
  encodeContactSecret,
  isValidOutgoingDraftValues,
  LoginSecretValue,
  loginCardFields,
  MESSAGE_REACTIONS,
  normalizeOneTimeCode,
  OutgoingDraftValues,
  outgoingDraftAnswer,
  outgoingDraftPresentation,
  parseCardExpiry,
  toolQuestionInitialDraft,
  toolQuestionSentValues,
} from "@rakazo/contracts";
export {
  answerableAskMessageIds,
  dismissableAskMessageIds,
  resolveAskChoice,
} from "../asks/answerable-ask.js";
export { askOptionLetter, isQuestionAskBlock, isSecretAskBlock } from "../asks/ask-kind.js";
export { separateAskAnswers } from "../asks/ask-replies.js";
export {
  SecretInputError,
  secretAnswer,
  secretDestination,
  secretFields,
  secretSubmitLabel,
} from "../asks/protected-input.js";
export {
  buildComposerMentionOptions,
  composerMentionQuery,
  filterComposerMentionTargets,
  splitMentionText,
  toThreadMentionPayload,
} from "../composer/composer-mentions.js";
export {
  appConnectedInput,
  appConnectLabel,
  appConnectRequest,
  appOAuthRequest,
  MCP_PRESET_CONNECTOR_ID,
} from "../integrations/app-connect.js";
export { CLOUD_STATUS, cloudAgentHttpsUrl } from "../integrations/cloud-agent.js";
export { secretAnswerRefusal, siteHost } from "../integrations/vault.js";
export type { ArtifactDateFilter, CalendarDay } from "../messages/attachments.js";
export {
  artifactTypeLabel,
  attachmentExtensionForMimeType,
  firstDayOfWeek,
  matchesArtifactDateFilter,
  matchesArtifactQuery,
} from "../messages/attachments.js";
export { eventLine } from "../messages/chat-events.js";
export { previewSnippet } from "../messages/markdown-plain.js";
export { projectMessageReactions } from "../messages/message-reactions.js";
export {
  blocksWithoutQuoteComments,
  channelMessageSender,
  isPageOriginReply,
  messageAuthorName,
  previewMessageText,
  quotableTextBlocks,
  replyAttachment,
  replyLabel,
  replyLineLabel,
} from "../messages/message-replies.js";
export { copyableMessageText } from "../messages/message-text.js";
export { canPinMessage, foldPeerReplies, jumpTargetId } from "../messages/message-visibility.js";
export {
  productLinkHref,
  productPhotos,
  productStoreName,
} from "../messages/product-card.js";
export { flatProductText } from "../messages/product-text.js";
export { peerExchangeLines } from "../peers/peer-exchanges.js";
export { loadPeerHistory } from "../peers/peer-history.js";
export { peerConversations } from "../peers/peer-messages.js";
export { formatFileSize } from "../primitives/format-file-size.js";
export { formatCompactDuration } from "../routines/routine-runs.js";
export { isApprovalAskBlock } from "../runs/action-approval.js";
export { normalizeRunError } from "../runs/run-error.js";
export {
  canRetryRun,
  HELPER_LABELS,
  helperCardState,
  isRunningHelperCard,
  isRunWorking,
} from "../runs/run-state.js";
export {
  isPendingTakeoverComputer,
  takeoverComputerSettledState,
} from "./thread-message-updates.js";
