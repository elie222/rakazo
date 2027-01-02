import { hostname } from "node:os";
import type {
  AgentRuntime,
  ArtifactStore,
  BackgroundJobPayloads,
  ConnectorProvider,
  JobPublisher,
  JobQueueOrder,
  ManagedConnectorProvider,
  MessagingSurface,
  SecretStore,
  WorkspaceExportLimits,
} from "@rakazo/adapter-kit";
import type { LabFeature } from "@rakazo/contracts";
import {
  attachmentCountFromEnv,
  availableChatApps,
  filterCatalogResultsForOrigin,
  mcpSourcePresetsFor,
  messagingProviderName,
  PUBLIC_INTEGRATION_CATALOG_URL,
  parseEnvFlag,
  phoneCallSettings,
  searchIntegrationCatalog,
  uploadSizeFromEnv,
} from "@rakazo/core";
import { resolveEncryptionKey } from "@rakazo/core/node/secrets-guard";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  chatHistoryRetentionDays,
  clearEndedRunEffects,
  createChatHistoryPruner,
  createRetentionPruner,
  createSecurityEventPruner,
  securityEventRetentionDays,
} from "@rakazo/db";
import { cliModelRuntime } from "../../cli-models/runtime.js";
import { reconcileCloudAgents } from "../../cloud-agents/cloud-agent-service.js";
import { browserEgressRouteIssuer } from "../../computers/browser-egress-run.js";
import { createIdleComputerSweeper } from "../../computers/computer-idle.js";
import { reconcileComputerUpdates } from "../../computers/computer-update.js";
import { createConnectorStack } from "../../integrations/connector-registry.js";
import type { RemoteConnectorDependencies } from "../../integrations/installed-connectors.js";
import { InstalledConnectorProvider } from "../../integrations/installed-connectors.js";
import { IntegrationProviderSettings } from "../../integrations/integration-provider-settings.js";
import { McpEventClient } from "../../mcp/events/event-client.js";
import { McpConnector, mcpStdioOptionsFromEnv } from "../../mcp/mcp-connector.js";
import { McpOAuthBroker } from "../../mcp/oauth/mcp-oauth.js";
import type { McpOAuthDefaultClients } from "../../mcp/oauth/mcp-oauth-default-clients.js";
import {
  defaultListsServer,
  McpOAuthDefaultClientSettings,
  parseMcpOAuthDefaultClients,
} from "../../mcp/oauth/mcp-oauth-default-clients.js";
import { reconcileMediaVideos } from "../../media/media-video-poll.js";
import { createMessagingContextLoader } from "../../messaging/messaging-context.js";
import { MessagingDelivery } from "../../messaging/messaging-delivery.js";
import { TeamChat } from "../../messaging/team-chat/team-chat.js";
import { ModelTeamChatEngagementJudge } from "../../messaging/team-chat/team-chat-judge.js";
import { modelCreditUsageLookup } from "../../model-credits/routing.js";
import { createModelCreditReconciler } from "../../models/credits/model-credit-reconciler.js";
import {
  deploymentModelUsageLookup,
  resolveDeploymentModel,
} from "../../models/deployment-model.js";
import { ExpoPushProvider } from "../../notifications/expo-push.js";
import { createPageRevisions } from "../../pages/page-revision.js";
import { paidServicesProviderId } from "../../payments/paid-services-factory.js";
import { reconcilePurchases } from "../../payments/purchase-poll.js";
import { pruneExpiredNativeCalendarRequests } from "../../personal-calendar/native-calendar.js";
import { createPhoneCallWakeReconciler } from "../../phone-calls/phone-call-wakes.js";
import { T3CodeConnections } from "../../providers/cloud-agent/t3code/t3code-connections.js";
import type { ComposioProvider } from "../../providers/integration/composio/composio-connector.js";
import {
  ComposioConnector,
  isComposioEnabled,
} from "../../providers/integration/composio/composio-connector.js";
import type { DigitalOceanEnvironmentValues } from "../../providers/integration/digitalocean/digitalocean-connector.js";
import {
  DigitalOceanConnector,
  digitalOceanActionGatewayTokenFromEnv,
  digitalOceanConfigFromEnv,
  isDigitalOceanEnabled,
} from "../../providers/integration/digitalocean/digitalocean-connector.js";
import type { PipedreamEnvironmentValues } from "../../providers/integration/pipedream/pipedream-connector.js";
import {
  isPipedreamEnabled,
  PipedreamConnector,
  pipedreamConfigFromEnv,
} from "../../providers/integration/pipedream/pipedream-connector.js";
import { deleteStrandedEndedRoutines } from "../../routines/routine-end.js";
import { createStrategicInitiativeReconciler } from "../../routines/strategic-initiative.js";
import { localModelsApiKey } from "../../runtime/pi/models/pi-local-provider-id.js";
import type { SecretCleanupDeps } from "../../secrets/secret-cleanup.js";
import { webOriginFromEnv } from "../../server/server-foundation.js";
import { workspaceSaveLimits } from "../../storage/workspace-save-policy.js";
import { taskCallbackRootKey } from "../../tasks/task-callbacks.js";
import { createWebProvider } from "../../web/web-provider-factory.js";
import { auditLogConfig, createAuditLogReconciler } from "../../webhooks/audit-forwarding.js";
import { createRunExecutor } from "../executor/executor.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { deploymentLabsFromEnv } from "../labs-env.js";
import { createBackgroundJobHandlers } from "../wakeups/background-job-handlers.js";
import { createJobReconciler } from "../wakeups/job-reconciler.js";

/**
 * Settings shared by the API and worker runtimes. Both processes read them through
 * `runRuntimeEnvFromProcess` so defaults, trimming and validation cannot drift.
 */
export interface RunRuntimeEnv extends PipedreamEnvironmentValues, DigitalOceanEnvironmentValues {
  dataDir: string;
  composioApiKey: string | undefined;
  cursorApiKey: string | undefined;
  deploymentModelKey: string | undefined;
  deploymentModelConfigured: boolean;
  /** The deployment default model runs on the host's credentials rather than a key. */
  deploymentModelHostCredentials: boolean;
  /** The deployment model, which judges ambient team-chat messages unless overridden. */
  defaultProvider: string;
  defaultModel: string;
  teamChatJudgeProvider: string | undefined;
  teamChatJudgeModel: string | undefined;
  mcpStdioEnabled: boolean;
  mcpStdioAllowedCommands: string[];
  mcpStdio: ReturnType<typeof mcpStdioOptionsFromEnv>;
  /** Deployment-owner escape for remote MCP on RFC1918 / Docker-network hosts. */
  mcpAllowPrivateEndpoint: boolean;
  /** Clients registered for every user, keyed by authorization server (MCP_OAUTH_DEFAULT_CLIENTS). */
  mcpOAuthDefaultClients: McpOAuthDefaultClients;
  pipedreamClientId: string | undefined;
  pipedreamClientSecret: string | undefined;
  pipedreamProjectId: string | undefined;
  pipedreamEnvironment: "development" | "production";
  /** Labs features this deployment turns on for every account. */
  deploymentLabs: LabFeature[];
  /** USER_DEVICES_ENABLED=false stops users connecting their own computers. Default on. */
  userDevicesEnabled: boolean;
  /** BROWSER_SYNC_ENABLED=true enables Chrome session sync for self-hosted/private installs. Default off. */
  browserSyncEnabled: boolean;
  phoneCallsEnabled: boolean;
  phoneCallRingSeconds: number;
  phoneCallCooldownMinutes: number;
  maxUploadSizeBytes: number;
  maxAttachmentsPerMessage: number;
  /** What one computer save may copy; read once from `WORKSPACE_SAVE_MAX_GB`. */
  workspaceSaveLimits: WorkspaceExportLimits;
  /** Only names a bot's address to it; the API receives the mail. */
  inboundEmailDomain: string | undefined;
  /** The web app's origin; an ask sent to a chat app links to the bot's chat there. */
  webOrigin: string;
  /** Optional integrations.sh-compatible catalog base URL. */
  integrationsCatalogUrl: string | undefined;
  sandboxSupervisorUrl: string;
  agentRuntime: string;
  wakeupDriver: string;
  expoAccessToken: string | undefined;
  /** PUSH_PREVIEWS_ENABLED=false keeps message text and names out of pushes. Default on. */
  pushPreviewsEnabled: boolean;
  botEmailSmtpUrl: string | undefined;
  /** A/B tests this deployment runs, by key; none by default. */
  experiments: string | undefined;
  /** Unknown chat senders auto-provision their own accounts when true. */
  messagingOpenSignup: boolean;
}

const INBOUND_EMAIL_DOMAIN_PATTERN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{0,58}[a-z0-9])$/;

function optionalEnv(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

function parseInboundEmailDomain(value: string | undefined): string | undefined {
  const domain = optionalEnv(value)?.toLowerCase();
  if (!domain) return undefined;
  // The last label is letters, or the ASCII form of an internationalized one.
  if (!INBOUND_EMAIL_DOMAIN_PATTERN.test(domain)) {
    throw new Error("INBOUND_EMAIL_DOMAIN must be a domain name such as bots.example.com");
  }
  return domain;
}

/** Shared runtime settings parsed once for both the API and worker processes. */
export function runRuntimeEnvFromProcess(source: NodeJS.ProcessEnv): RunRuntimeEnv {
  const deploymentModel = resolveDeploymentModel(source);
  return {
    dataDir: source.DATA_DIR ?? "./data",
    encryptionKey: resolveEncryptionKey(source),
    composioApiKey: optionalEnv(source.COMPOSIO_API_KEY),
    cursorApiKey: optionalEnv(source.CURSOR_API_KEY),
    deploymentModelKey: deploymentModel.key,
    deploymentModelConfigured: deploymentModel.configured,
    deploymentModelHostCredentials: deploymentModel.hostCredentials,
    defaultProvider: deploymentModel.provider,
    defaultModel: deploymentModel.model,
    teamChatJudgeProvider: optionalEnv(source.TEAM_CHAT_JUDGE_PROVIDER),
    teamChatJudgeModel: optionalEnv(source.TEAM_CHAT_JUDGE_MODEL),
    mcpStdioEnabled: source.MCP_STDIO_ENABLED === "true",
    mcpStdioAllowedCommands: (source.MCP_STDIO_ALLOWED_COMMANDS ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
    mcpStdio: mcpStdioOptionsFromEnv(source),
    mcpAllowPrivateEndpoint: source.MCP_ALLOW_PRIVATE_ENDPOINT === "true",
    mcpOAuthDefaultClients: parseMcpOAuthDefaultClients(source.MCP_OAUTH_DEFAULT_CLIENTS),
    pipedreamClientId: optionalEnv(source.PIPEDREAM_CLIENT_ID),
    pipedreamClientSecret: optionalEnv(source.PIPEDREAM_CLIENT_SECRET),
    pipedreamProjectId: optionalEnv(source.PIPEDREAM_PROJECT_ID),
    pipedreamEnvironment:
      source.PIPEDREAM_ENVIRONMENT === "production" ? "production" : "development",
    digitaloceanActionGatewayToken: digitalOceanActionGatewayTokenFromEnv(source),
    deploymentLabs: deploymentLabsFromEnv(source),
    userDevicesEnabled: parseEnvFlag("USER_DEVICES_ENABLED", source.USER_DEVICES_ENABLED, true),
    ...phoneCallSettings(source),
    browserSyncEnabled: source.BROWSER_SYNC_ENABLED === "true",
    maxUploadSizeBytes: uploadSizeFromEnv(source),
    maxAttachmentsPerMessage: attachmentCountFromEnv(source),
    workspaceSaveLimits: workspaceSaveLimits(source),
    inboundEmailDomain: parseInboundEmailDomain(source.INBOUND_EMAIL_DOMAIN),
    webOrigin: webOriginFromEnv(source),
    integrationsCatalogUrl: optionalEnv(source.INTEGRATIONS_CATALOG_URL),
    sandboxSupervisorUrl: source.SANDBOX_SUPERVISOR_URL ?? "http://127.0.0.1:7091",
    agentRuntime: source.AGENT_RUNTIME ?? "pi",
    wakeupDriver: source.WAKEUP_DRIVER ?? "graphile",
    expoAccessToken: optionalEnv(source.EXPO_ACCESS_TOKEN),
    pushPreviewsEnabled: parseEnvFlag("PUSH_PREVIEWS_ENABLED", source.PUSH_PREVIEWS_ENABLED, true),
    botEmailSmtpUrl: optionalEnv(source.BOT_EMAIL_SMTP_URL),
    experiments: optionalEnv(source.EXPERIMENTS),
    messagingOpenSignup: source.MESSAGING_OPEN_SIGNUP === "true",
  };
}

/** Test stand-ins the API can put in place of the configured connectors. */
export interface ConnectorRuntimeOverrides {
  network?: RemoteConnectorDependencies;
  composio?: ComposioProvider;
  pipedream?: ManagedConnectorProvider;
  /** Registered beside the configured providers. */
  connectors?: ConnectorProvider[];
}

/** MCP, installed and integration connectors, in the one registry runs use. */
export function createConnectorRuntime(
  env: RunRuntimeEnv,
  deps: {
    prisma: PrismaClient;
    secrets: SecretStore;
    events: ThreadEvents;
    jobs: SecretCleanupDeps["jobs"];
  },
  overrides: ConnectorRuntimeOverrides = {},
) {
  const { prisma, secrets } = deps;
  const { network, composio } = overrides;
  const mcpOAuthDefaults = new McpOAuthDefaultClientSettings(
    prisma,
    secrets,
    env.mcpOAuthDefaultClients,
  );
  const mcpOAuth = new McpOAuthBroker(
    prisma,
    secrets,
    network,
    env.mcpAllowPrivateEndpoint,
    deps.jobs,
    mcpOAuthDefaults,
  );
  const mcp = new McpConnector(
    prisma,
    secrets,
    {
      stdioEnabled: env.mcpStdioEnabled,
      allowedCommands: env.mcpStdioAllowedCommands,
      ...env.mcpStdio,
      network,
      events: deps.events,
      allowPrivateEndpoint: env.mcpAllowPrivateEndpoint,
    },
    mcpOAuth,
  );
  const mcpEvents = new McpEventClient(
    prisma,
    secrets,
    mcpOAuth,
    network,
    env.mcpAllowPrivateEndpoint,
  );
  const pipedreamConfig = pipedreamConfigFromEnv(env);
  const pipedream =
    overrides.pipedream ??
    (isPipedreamEnabled(pipedreamConfig) ? new PipedreamConnector(pipedreamConfig) : undefined);
  const digitalOceanConfig = digitalOceanConfigFromEnv(env);
  const digitalocean = isDigitalOceanEnabled(digitalOceanConfig)
    ? new DigitalOceanConnector(digitalOceanConfig)
    : undefined;
  const installed = new InstalledConnectorProvider(
    prisma,
    secrets,
    network,
    env.mcpAllowPrivateEndpoint,
  );
  const integrationSettings = new IntegrationProviderSettings(prisma, secrets, env.encryptionKey, {
    composio:
      composio ??
      (isComposioEnabled(env.composioApiKey)
        ? new ComposioConnector({ apiKey: env.composioApiKey })
        : undefined),
    pipedream,
    digitalocean,
  });
  const stack = createConnectorStack(composio, [
    installed,
    ...integrationSettings
      .providers()
      .filter((provider) => !composio || provider.describe().id !== "composio"),
    mcp,
    ...(overrides.connectors ?? []),
  ]);
  integrationSettings.warmDirectories();
  const userCloudAgents = new T3CodeConnections(prisma, mcpOAuth, {
    ...network,
    allowPrivateEndpoint: env.mcpAllowPrivateEndpoint,
  });
  return {
    mcpOAuth,
    mcpOAuthDefaults,
    mcp,
    mcpEvents,
    pipedream,
    digitalocean,
    installed,
    integrationSettings,
    stack,
    userCloudAgents,
    networkFetch: network?.fetch,
  };
}

export type ConnectorRuntime = ReturnType<typeof createConnectorRuntime>;

type SetByRunRuntime =
  | "browserEgress"
  | "connector"
  | "connectors"
  | "mcpEvents"
  | "userCloudAgents"
  | "listConnectedPlugins"
  | "secrets"
  | "mcpAllowPrivateEndpoint"
  | "deploymentModelKey"
  | "deploymentModelConfigured"
  | "dataDir"
  | "deploymentLabs"
  | "phoneCallsEnabled"
  | "browserSyncEnabled"
  | "phoneCallRingSeconds"
  | "phoneCallCooldownMinutes"
  | "inboundEmailDomain"
  | "maxUploadSizeBytes"
  | "maxAttachmentsPerMessage"
  | "messaging"
  | "messagingDelivery";

/** The run executor and the background job handlers that drive it. */
export function createRunRuntime(
  env: RunRuntimeEnv,
  connectors: ConnectorRuntime,
  deps: Omit<ExecutorDeps, SetByRunRuntime> & {
    /** Also keeps one sender's direct-message settles in order. */
    jobs: JobPublisher & JobQueueOrder;
    artifacts: ArtifactStore;
    pageRevisionRuntime: AgentRuntime;
    messaging?: MessagingSurface;
    /** Whether a connected workspace still has its bot installed. */
    isMessagingInstallationActive?: (installationId: string) => Promise<boolean>;
    /** Answers the lifecycle-mail job where account mail is configured. */
    meetingWork?: (job: BackgroundJobPayloads["meeting.work"]) => Promise<unknown>;
    lifecycleEmail?: (job: BackgroundJobPayloads["email.lifecycle"]) => Promise<void>;
  },
) {
  const {
    messaging,
    isMessagingInstallationActive,
    lifecycleEmail,
    meetingWork,
    pageRevisionRuntime,
    ...executorDeps
  } = deps;
  const { meetingCalendar } = deps;
  const runtime = cliModelRuntime(env, deps.runtime, deps);
  const messagingDelivery = messaging
    ? new MessagingDelivery({
        prisma: deps.prisma,
        messaging,
        events: deps.events,
        jobs: deps.jobs,
        artifacts: deps.artifacts,
        webOrigin: env.webOrigin,
      })
    : undefined;
  const teamChat = messaging
    ? new TeamChat({
        prisma: deps.prisma,
        events: deps.events,
        jobs: deps.jobs,
        isInstallationActive: isMessagingInstallationActive,
        judge: new ModelTeamChatEngagementJudge({
          prisma: deps.prisma,
          runtime,
          secrets: deps.secretStore,
          deploymentProvider: env.defaultProvider,
          deploymentModel: env.defaultModel,
          deploymentModelKey: env.deploymentModelKey,
          allowPrivateEndpoint: env.mcpAllowPrivateEndpoint,
          ...(env.teamChatJudgeProvider && env.teamChatJudgeModel
            ? {
                providerOverride: env.teamChatJudgeProvider,
                modelOverride: env.teamChatJudgeModel,
              }
            : {}),
        }),
      })
    : undefined;
  const executor = createRunExecutor({
    ...executorDeps,
    runtime,
    browserEgress: browserEgressRouteIssuer(
      deps.prisma,
      deps.userDevices,
      env.webOrigin,
      env.encryptionKey,
    ),
    maxUploadSizeBytes: env.maxUploadSizeBytes,
    maxAttachmentsPerMessage: env.maxAttachmentsPerMessage,
    connector: connectors.stack.connector,
    connectors: connectors.stack.connector,
    mcpSourcePresets: async () => {
      const configured = await connectors.integrationSettings.configuredIds();
      const paidProvider = paidServicesProviderId();
      return mcpSourcePresetsFor(
        env.webOrigin,
        paidProvider ? [...configured, paidProvider] : configured,
      );
    },
    hasDefaultMcpOAuthClient: async (endpoint) =>
      defaultListsServer(await connectors.mcpOAuthDefaults.load(), endpoint),
    searchPublicMcpCatalog:
      executorDeps.searchPublicMcpCatalog ??
      (async (query, signal) =>
        filterCatalogResultsForOrigin(
          await searchIntegrationCatalog({
            baseUrl: env.integrationsCatalogUrl ?? PUBLIC_INTEGRATION_CATALOG_URL,
            query,
            signal,
            fetch: connectors.networkFetch,
          }),
          env.webOrigin,
        )),
    mcpEvents: connectors.mcpEvents,
    userCloudAgents: connectors.userCloudAgents,
    listConnectedPlugins: (userId) => connectors.integrationSettings.listConnectedPlugins(userId),
    secrets: [
      env.deploymentModelKey ?? "",
      localModelsApiKey() ?? "",
      env.composioApiKey ?? "",
      env.cursorApiKey ?? "",
      process.env.TYPESAFE_API_KEY ?? "",
    ].filter(Boolean),
    mcpAllowPrivateEndpoint: env.mcpAllowPrivateEndpoint,
    deploymentModelKey: env.deploymentModelKey,
    deploymentModelConfigured: env.deploymentModelConfigured,
    dataDir: env.dataDir,
    deploymentLabs: env.deploymentLabs,
    phoneCallsEnabled: env.phoneCallsEnabled,
    browserSyncEnabled: env.browserSyncEnabled,
    phoneCallRingSeconds: env.phoneCallRingSeconds,
    phoneCallCooldownMinutes: env.phoneCallCooldownMinutes,
    inboundEmailDomain: env.inboundEmailDomain,
    messaging: messaging
      ? {
          ...createMessagingContextLoader(deps.prisma),
          surface: messaging,
          chatApps: () =>
            availableChatApps(
              messaging.platforms().map((platform) => platform.provider),
              Boolean(isMessagingInstallationActive),
            ).map(messagingProviderName),
        }
      : undefined,
    messagingDelivery,
    web: executorDeps.web ?? createWebProvider(),
  });
  const pageRevisions = createPageRevisions({
    prisma: deps.prisma,
    events: deps.events,
    jobs: deps.jobs,
    runtime: cliModelRuntime(env, pageRevisionRuntime, deps),
    resolveModel: executor.resolveModel,
  });
  const jobHandlers = createBackgroundJobHandlers({
    pageRevisionWork: pageRevisions.work,
    executor,
    prisma: deps.prisma,
    sandbox: deps.sandbox,
    home: deps.home,
    dataDir: env.dataDir,
    artifacts: deps.artifacts,
    jobs: deps.jobs,
    events: deps.events,
    // Every container runs node as the same pid, and deploys run old and new side by side.
    workerId: `${hostname()}:${process.pid}`,
    runtime,
    notifications: deps.notifications instanceof ExpoPushProvider ? deps.notifications : undefined,
    secretStore: deps.secretStore,
    memoryProviders: deps.memoryProviders,
    deploymentModelKey: env.deploymentModelKey,
    deploymentModelConfigured: env.deploymentModelConfigured,
    messagingDelivery,
    teamChat,
    connectors: connectors.stack.connector,
    cloudAgent: deps.cloudAgent,
    userCloudAgents: connectors.userCloudAgents,
    paymentWallet: deps.paymentWallet,
    mediaGeneration: deps.mediaGeneration,
    phoneCalls: deps.phoneCalls,
    maxUploadSizeBytes: env.maxUploadSizeBytes,
    lifecycleEmail,
    meetingWork,
    meetingCalendarSync:
      meetingCalendar && (({ connectionId }) => meetingCalendar.sync(connectionId)),
    taskCallbackRootKey: taskCallbackRootKey(env.encryptionKey),
  });
  return { runtime, executor, jobHandlers, messagingDelivery, teamChat, pageRevisions };
}

type JobReconcilerDeps = Parameters<typeof createJobReconciler>[0];

/** The periodic recovery and cleanup passes; the worker adds the ones that need its pool. */
export function createRunReconciler(
  deps: Pick<
    ExecutorDeps,
    | "analytics"
    | "phoneCalls"
    | "prisma"
    | "jobs"
    | "events"
    | "notifications"
    | "billingEnabled"
    | "mediaGeneration"
    | "secretStore"
  > & {
    cloudAgent: NonNullable<ExecutorDeps["cloudAgent"]> | null;
    userCloudAgents?: ExecutorDeps["userCloudAgents"];
    paymentWallet: NonNullable<ExecutorDeps["paymentWallet"]> | null;
  },
  workerOnly: Pick<
    JobReconcilerDeps,
    | "leadership"
    | "reconcileRoutineRetryNotices"
    | "reconcileHomeCache"
    | "reconcileHomeStorage"
    | "reconcileDeadJobs"
    | "reconcileAbandonedWorkers"
    | "reconcileAppTriggers"
  > = {},
  chat: { messagingDelivery?: MessagingDelivery; teamChat?: TeamChat } = {},
) {
  const { prisma, jobs, cloudAgent, paymentWallet, mediaGeneration } = deps;
  const { messagingDelivery, teamChat } = chat;
  const chatHistoryDays = chatHistoryRetentionDays();
  return createJobReconciler({
    prisma,
    jobs,
    events: deps.events,
    notifications: deps.notifications,
    ...workerOnly,
    reconcilePhoneCallWakes: deps.phoneCalls
      ? createPhoneCallWakeReconciler(prisma, jobs)
      : undefined,
    reconcileChatDelivery:
      messagingDelivery && teamChat
        ? async () => {
            await messagingDelivery.sweepStalled();
            await teamChat.sweepStalled();
          }
        : undefined,
    reconcileModelCredits: createModelCreditReconciler({
      analytics: deps.analytics,
      prisma,
      lookup: deploymentModelUsageLookup(),
      lookupForOffering: (offering) => modelCreditUsageLookup(prisma, deps.secretStore, offering),
    }),
    reconcileStrategicInitiatives: createStrategicInitiativeReconciler({
      prisma,
      jobs,
      billingEnabled: deps.billingEnabled,
    }),
    reconcileCloudAgents: () =>
      reconcileCloudAgents({ prisma, jobs, cloudAgent, userCloudAgents: deps.userCloudAgents }),
    reconcilePurchases: () => reconcilePurchases({ prisma, jobs, paymentWallet }),
    reconcileMediaVideos: () => reconcileMediaVideos({ prisma, jobs, mediaGeneration }),
    reconcileComputerUpdates: () => reconcileComputerUpdates({ prisma, jobs, events: deps.events }),
    reconcileSecurityEventRetention: createSecurityEventPruner(
      prisma,
      securityEventRetentionDays(),
    ),
    reconcileAuditLog: createAuditLogReconciler(prisma, auditLogConfig()),
    reconcileChatHistoryRetention: createChatHistoryPruner(prisma, chatHistoryDays, {
      onChange: (spaceId, kind) => deps.events.publishSpaceChange?.(spaceId, kind),
    }),
    reconcileNativeCalendarRetention: createRetentionPruner(
      "native_calendar_requests",
      (now) => pruneExpiredNativeCalendarRequests(prisma, now),
      { intervalMs: 60_000 },
    ),
    reconcileEndedRunEffects: createRetentionPruner(
      "tool_payload",
      (now) => clearEndedRunEffects(prisma, now),
      { intervalMs: 10 * 60_000 },
    ),
    reconcileIdleComputers: createIdleComputerSweeper({ prisma, jobs, events: deps.events }),
    reconcileEndedRoutines: () => deleteStrandedEndedRoutines({ prisma, events: deps.events }),
  });
}
