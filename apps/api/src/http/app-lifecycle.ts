import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type {
  AgentContextStrategy,
  AgentRuntime,
  BillingProvider,
  BrowserProvider,
  ConnectorProvider,
  MessagingSurface,
  NotificationProvider,
  RealtimeFanout,
  SandboxProvider,
  TransactionalEmailProvider,
  WebProvider,
} from "@rakazo/adapter-kit";
import type {
  CloudAgentConnection,
  PluginRepoFetcher,
  PluginTextReader,
  RemoteConnectorDependencies,
  UserDeviceGateway,
} from "@rakazo/adapters";
import type { PrismaClient } from "@rakazo/db";
import type { Logger } from "@rakazo/logging";

type UpgradeListener = (request: IncomingMessage, socket: Duplex, head: Buffer) => void;

export interface AppTestOverrides {
  prisma?: PrismaClient;
  realtime?: RealtimeFanout;
  sandbox?: SandboxProvider;
  /** Test-only connector providers registered beside the configured ones. */
  connectors?: ConnectorProvider[];
  messaging?: MessagingSurface;
  email?: TransactionalEmailProvider;
  notifications?: NotificationProvider;
  billing?: BillingProvider;
  remoteConnectors?: RemoteConnectorDependencies;
  pluginRepoFetcher?: PluginRepoFetcher;
  pluginMarketplaceRead?: PluginTextReader;
  modelConnectionFetch?: typeof fetch;
  /** Test-only transport for subscription OAuth provider exchanges. */
  modelOAuthFetch?: typeof fetch;
  logger?: Logger;
  runtime?: AgentRuntime;
  contextStrategy?: AgentContextStrategy;
  /** Test-only stand-in for desktops connected to this server. */
  userDevices?: UserDeviceGateway;
  /** Test-only present moment the agent is told. */
  now?: () => Date;
  /** Test-only web search and fetch. */
  web?: WebProvider;
  /** Test-only page browser. */
  browser?: BrowserProvider;
  /** Test-only cloud coding agent connection. */
  cloudAgent?: CloudAgentConnection | null;
}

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
