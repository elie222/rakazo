/**
 * What a client needs to keep one open thread current from its snapshot and live events, without
 * loading the rest of core. Every client folds events through these, so they agree on the result.
 */
export { needsThreadSnapshotAfterEvent } from "../messages/events.js";
export type {
  JumpedThreadWindow,
  MessageIdentity,
  ThreadHistory,
  ThreadSnapshotSource,
  ThreadView,
} from "../messages/message-pages.js";
export {
  allThreadViewMessages,
  appendJumpedNewerPage,
  applyCachedSnapshot,
  cacheableThreadSnapshot,
  createThreadView,
  leaveJumpedWindow,
  openJumpedWindow,
  prependJumpedOlderPage,
  prependThreadHistoryPage,
  reconcileThreadViewRefresh,
  recordThreadImageSkips,
  recordThreadViewImageSkips,
  resetThreadViewHistory,
  visibleThreadMessages,
  visibleThreadOlderCursor,
} from "../messages/message-pages.js";
export { isActive } from "../runs/run-state.js";
export type {
  LiveThreadMessage,
  LiveThreadSnapshot,
  ThreadSnapshotEvent,
} from "./thread-snapshot-events.js";
export {
  activeThreadRuns,
  applyEventToThreadView,
  applySendReceiptToThreadView,
  applyThreadSendReceipt,
  clearThreadView,
  mergeThreadSnapshot,
  reconcileRefreshedThreadView,
  reduceThreadSnapshot,
  rememberTerminalRun,
} from "./thread-snapshot-events.js";
