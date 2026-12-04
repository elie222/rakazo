/** What a client needs to run a voice call's turns: one entry for clients that bundle core per entry. */

export { isApprovalAskBlock, isSecretAskBlock } from "../runs/action-approval.js";
export { isRunWorking } from "../runs/run-state.js";
export { callClientNonce } from "./call-nonce.js";
export type { CallExchange } from "./call-session.js";
export {
  CALL_FAREWELL_TIMEOUT_MS,
  callRunStatus,
  callTurn,
  pendingCallSecretAsk,
  withBotSpeech,
} from "./call-session.js";
export { isFarewell } from "./farewell.js";
export { speechFromBlocks } from "./speech-text.js";
