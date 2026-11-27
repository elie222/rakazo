/**
 * What a client needs to keep one open thread current from its snapshot and live events, without
 * loading the rest of core. Every client folds events through these, so they agree on the result.
 */
export { isRunTerminalEvent, needsThreadSnapshotAfterEvent } from "../messages/events.js";
export { prependThreadHistoryPage } from "../messages/message-pages.js";
export { isActive } from "../runs/run-state.js";
export type {
  LiveThreadMessage,
  LiveThreadRun,
  LiveThreadSnapshot,
  ThreadSnapshotEvent,
} from "./thread-snapshot-events.js";
export {
  activeThreadRuns,
  applyThreadSendReceipt,
  mergeThreadSnapshot,
  reduceThreadSnapshot,
  rememberTerminalRun,
} from "./thread-snapshot-events.js";
