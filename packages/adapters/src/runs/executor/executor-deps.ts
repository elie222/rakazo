import type {
  AgentContextStrategy,
  AgentHomeStore,
  AgentRuntime,
  ArtifactStore,
  AutoReviewProvider,
  BrowserProvider,
  ConnectorProvider,
  CredentialProxyProvider,
  JobPublisher,
  ManagedConnectorProvider,
  MediaGenerationProvider,
  MemoryStore,
  MessagingSurface,
  NotificationProvider,
  PaidServiceProvider,
  PaymentWalletProvider,
  ProductAnalytics,
  RealtimeFanout,
  SandboxProvider,
  SecretStore,
  TransactionalEmailProvider,
  WebProvider,
} from "@rakazo/adapter-kit";
import type { IntegrationCatalogResult, LabFeature, McpSourcePreset } from "@rakazo/contracts";
import type { PrismaClient, RunLease, ThreadEvents } from "@rakazo/db";
import type { Experiments } from "../../analytics/experiments.js";
import type {
  CloudAgentConnection,
  UserCloudAgents,
} from "../../cloud-agents/cloud-agent-factory.js";
import type { BrowserEgressRouteIssuer } from "../../computers/browser-egress-run.js";
import type { UserDeviceGateway } from "../../computers/host/user-device-protocol.js";
import type { McpEventClient } from "../../mcp/events/event-client.js";
import type { RemoteTransportDependencies } from "../../mcp/remote-mcp.js";
import type { MeetingCalendarService } from "../../meetings/calendar/calendar-service.js";
import type { MemoryProviderResolver } from "../../memory/memory-provider-factory.js";
import type { MessagingDelivery } from "../../messaging/messaging-delivery.js";
import type { PhoneCallService } from "../../phone-calls/phone-call-service.js";
import type { RoutineEventJudge } from "../../routines/routine-event-check.js";
import type { CodexLiveCatalog } from "../../runtime/pi/models/pi-codex-catalog.js";
export interface ExecutorDeps {
  meetingCalendar?: Pick<MeetingCalendarService, "sync" | "prepareCalendarCleanup">;
  /** The present moment the agent is told; evals move it to a follow-up's due time. */
  now?: () => Date;
  maxUploadSizeBytes?: number;
  maxAttachmentsPerMessage?: number;
  contextStrategy?: AgentContextStrategy;
  prisma: PrismaClient;
  events: ThreadEvents;
  runtime: AgentRuntime;
  sandbox: SandboxProvider;
  memory: MemoryStore;
  memoryProviders: MemoryProviderResolver;
  home: AgentHomeStore;
  artifacts?: ArtifactStore;
  connector?: ConnectorProvider;
  mcpEvents?: Pick<
    McpEventClient,
    "poll" | "stillAuthorized" | "servers" | "types" | "schema" | "validate"
  >;
  connectors?: {
    managed(id: string): ManagedConnectorProvider | undefined;
    managedProviders?(): ManagedConnectorProvider[];
  };
  /** Built-in MCP presets this deployment can connect, offered alongside managed app catalogs. */
  mcpSourcePresets?: () => Promise<McpSourcePreset[]>;
  /** True when the deployment has an admin-configured default OAuth client covering this endpoint. */
  hasDefaultMcpOAuthClient?: (endpoint: string) => Promise<boolean>;
  /** Fallback search against the public MCP directory when managed catalogs and presets miss. */
  searchPublicMcpCatalog?: (
    query: string,
    signal: AbortSignal,
  ) => Promise<IntegrationCatalogResult[]>;
  secrets: string[];
  secretStore: SecretStore;
  billingEnabled?: boolean;
  /** Measures when a run first spends an own-key plan's credit grant. */
  analytics?: ProductAnalytics;
  /** Which A/B variant a person gets; every test is at its control without it. */
  experiments?: Pick<Experiments, "variant">;
  deploymentModelKey?: string;
  /** The deployment default model can run; see resolveDeploymentModel. */
  deploymentModelConfigured?: boolean;
  dataDir?: string;
  notifications?: NotificationProvider;
  jobs: JobPublisher;
  /** Labs features this deployment turns on for every account. */
  deploymentLabs?: readonly LabFeature[];
  phoneCallsEnabled?: boolean;
  browserSyncEnabled?: boolean;
  /** Calls a bot places to phone numbers; absent where telephony is not configured. */
  phoneCalls?: PhoneCallService;
  /** The domain bot email addresses are on; absent when this server receives no email. */
  inboundEmailDomain?: string;
  /** Checks an event against the description of a routine it would start. */
  eventJudge?: RoutineEventJudge;
  /** External app push triggers (direct Gmail, Composio, Pipedream, etc.) for schedule tools. */
  appTriggers?: {
    getProvider(id: string): unknown;
    reconcileForOwner(spaceId: string, userId: string): Promise<void>;
    listAccounts?(actor: {
      spaceId: string;
      userId: string;
    }): Promise<Array<{ id: string; provider: string; app: string; label: string }>>;
    discoverTriggers?(
      actor: { spaceId: string; userId: string },
      input: { provider?: string; app?: string; event?: string },
    ): Promise<
      Array<{
        provider: string;
        app: string;
        event: string;
        label: string;
        description?: string;
        fields?: readonly string[];
        configSchema?: Record<string, unknown>;
      }>
    >;
  };
  /** Sends a bot's email from its own address; absent when this server sends no email. */
  email?: TransactionalEmailProvider;
  phoneCallCooldownMinutes?: number;
  phoneCallRingSeconds?: number;
  /** Messaging surface; absent means zero identity queries and no chat prompts. */
  messaging?: {
    /**
     * Whether this chat reaches a chat app: a member's private chat their own link, a shared
     * chat its owner's.
     */
    hasIdentity(
      bot: { id: string; userId: string; conversationMode: string },
      privateMemberUserId: string | null,
    ): Promise<boolean>;
    /** Names of the chat apps people can connect on this deployment. */
    chatApps?(): string[];
    /** The chat apps themselves, for the tools that act in a team chat conversation. */
    surface?: MessagingSurface;
  };
  /** Sends what runs say to the chat apps their turns came from; absent without one. */
  messagingDelivery?: MessagingDelivery;
  listConnectedPlugins?: (
    userId: string,
  ) => Promise<{ slugs: string[]; refs?: string[]; refsFailed?: boolean }>;
  /** Builtin web_search / web_fetch. Defaults to keyless HTTP when omitted. */
  web?: WebProvider;
  mediaGeneration?: MediaGenerationProvider;
  paidServices?: PaidServiceProvider;
  credentialProxy?: CredentialProxyProvider;
  /** Page browser (DOM refs) on the bot computer. Defaults to the sandbox live browser when supported. */
  browser?: BrowserProvider;
  secretHttp?: RemoteTransportDependencies;
  /** Allow RFC1918 / Docker-network MCP URLs when the operator enabled the escape. */
  mcpAllowPrivateEndpoint?: boolean;
  /** Remote cloud coding agents. Null/omit means tools stay uninjected. */
  cloudAgent?: CloudAgentConnection | null;
  /** Environments users connected themselves; a run uses its user's before the deployment's. */
  userCloudAgents?: UserCloudAgents;
  /** The deployment's payment wallet. Null/omit means purchase tools stay uninjected. */
  paymentWallet?: PaymentWalletProvider | null;
  /** Optional Auto Review verifier. When omitted, the factory selects from env (llm | jev | scripted). */
  autoReview?: AutoReviewProvider;
  /**
   * Live Codex model catalog; when present, a statically excluded Codex model
   * can still run for the OAuth account whose backend lists it.
   */
  codexCatalog?: CodexLiveCatalog;
  /** The run starter's connected desktop; absent never offers user_computer_shell. */
  userDevices?: UserDeviceGateway;
  browserEgress?: BrowserEgressRouteIssuer;
  /** Aborts when this process's runs must stop: each hands itself back to start elsewhere. */
  shutdownSignal?: AbortSignal;
  /** Optional later worker deadline for a final workspace save and reply. */
  checkpointShutdownSignal?: AbortSignal;
  /**
   * Aborts when this process begins to stop, for one that lets running turns end before
   * `shutdownSignal` (see `drainRuns`): from then on it claims no run.
   */
  stoppingSignal?: AbortSignal;
  /** Tells running attempts their run or computer lease changed; without it they poll as before. */
  realtime?: RealtimeFanout;
  /** Set by withRunLease for one attempt; that run's history writes carry its lease. */
  runLease?: RunLease & { runId: string; requestThreadId?: string };
}
