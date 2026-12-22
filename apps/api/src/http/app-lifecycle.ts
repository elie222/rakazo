import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

type UpgradeListener = (request: IncomingMessage, socket: Duplex, head: Buffer) => void;

export interface AppLifecycle {
  awaitIdle?: () => Promise<void>;
  backgroundFailures?: () => Array<{ name: string; count: number }>;
  /** Node `upgrade` listener for desktop device and phone call sockets; absent when both are off. */
  handleUpgrade?: UpgradeListener;
  /** The same for the inbound-only listener: phone call audio alone. */
  handleInboundUpgrade?: UpgradeListener;
  /**
   * Stops claiming new runs immediately. With `letRunsFinish`, turns have RUN_DRAIN_MS and
   * final workspace saves have CHECKPOINT_DRAIN_MS from shutdown. A stop without it hands
   * both back at once, even during a drain. Teardown also waits for `connectionsClosed`.
   */
  stop: (options?: { letRunsFinish?: boolean; connectionsClosed?: Promise<void> }) => Promise<void>;
}
