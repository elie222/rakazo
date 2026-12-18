import type { CodexLiveCatalog } from "@rakazo/adapters";
import {
  mcpStdioRefusal,
  providerCatalogCache,
  teamBotWorkspaceDirectory,
  validateBotModelChange,
  wakeableComputerRef,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { canonicalPiProviderId, ModelConnectInputSchema } from "@rakazo/contracts";
import {
  isCredentialWorkspacePath,
  isSafeWorkspaceImportPath,
  looksLikeCredential,
} from "@rakazo/core";
import type { createGroupRepos, createRepos } from "@rakazo/db";
import {
  findModelCredential,
  IsolationError,
  Prisma,
  parseComputerMode,
  personalModelIn,
  serverSecretIn,
  withTransactionRetry,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { managedAppCatalog } from "../account/onboarding.js";
import { isAdmin } from "../auth/admins.js";
import type { createMcpServers } from "../integrations/mcp-servers.js";
import { mcpCredentialRecords, mcpStdioPolicy } from "../integrations/mcp-servers.js";
import type { createModelConnector } from "../models/model-credentials.js";
import {
  createImportedModelCredential,
  prepareModelCredential,
} from "../models/model-credentials.js";
import type { RouterDeps } from "../router.js";
import { computerContext } from "../routes/shared.js";
import type { createRoutineAnnouncer } from "../routines/routines.js";
import { assertRoutineSchedule, routineNextRunAt, routineRowData } from "../routines/routines.js";
import type { AgentImportServices } from "./agent-import.js";

export function createAgentImportServices({
  deps,
  repos,
  groupRepos,
  codexCatalog,
  verifyModelConnection,
  botModelValidation,
  prepareMcpServer,
  insertMcpServer,
  announceRoutine,
}: {
  deps: RouterDeps;
  repos: ReturnType<typeof createRepos>;
  groupRepos?: ReturnType<typeof createGroupRepos>;
  codexCatalog: CodexLiveCatalog;
  verifyModelConnection: ReturnType<typeof createModelConnector>["verifyModelConnection"];
  botModelValidation: (actor: Actor) => Parameters<typeof validateBotModelChange>[0];
  prepareMcpServer: ReturnType<typeof createMcpServers>["prepareMcpServer"];
  insertMcpServer: ReturnType<typeof createMcpServers>["insertMcpServer"];
  announceRoutine: ReturnType<typeof createRoutineAnnouncer>;
}) {
  type ImportKey = {
    credential: Parameters<typeof prepareModelCredential>[2];
    prepared: Awaited<ReturnType<typeof prepareModelCredential>>;
  };
  const agentImportServices: AgentImportServices<ImportKey> = {
    prisma: deps.prisma,
    // Serializable so the create-only key check cannot race a connection saved meanwhile.
    createBot: (actor, input) =>
      withTransactionRetry(() =>
        repos.createBot(actor, {
          ...input,
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        }),
      ),
    hasModelConnection: async (actor, provider) =>
      Boolean(await findModelCredential(deps.prisma, actor, provider)),
    mcpCredentialValues: async (actor, server) => {
      const secret = await deps.prisma.secret.findFirst({
        where: { id: server.secretId, ...serverSecretIn(actor) },
      });
      if (!secret) return null;
      // A decrypt or parse error can quote the secret, so it is neither rethrown nor logged.
      try {
        return mcpCredentialRecords(
          JSON.parse(await deps.secrets.load(secret.ciphertext, { recordId: secret.id })),
        );
      } catch {
        getLogger().warn("imported mcp server credential could not be read", {
          "mcp.server.id": server.id,
        });
        return null;
      }
    },
    connectedProviders: async (actor, providers) => {
      const rows = await deps.prisma.userModelCredential.findMany({
        where: personalModelIn(actor),
        select: { provider: true },
      });
      const have = new Set(rows.map((row) => canonicalPiProviderId(row.provider)));
      return new Set(providers.filter((provider) => have.has(canonicalPiProviderId(provider))));
    },
    validateBotModel: async (actor, provider, modelId) => {
      const result = await validateBotModelChange(botModelValidation(actor), {
        userId: actor.userId,
        spaceId: actor.spaceId,
        provider,
        model: modelId,
        thinkingLevel: undefined,
        current: { provider: null, model: null },
      });
      return result.ok ? null : result.error;
    },
    stdioAllowed: async (actor) => {
      const admin = await isAdmin(deps, actor.userId);
      return (command) => admin && !mcpStdioRefusal(command, mcpStdioPolicy(deps));
    },
    prepareModelKey: async (actor, input, signal) => {
      const connect = ModelConnectInputSchema.parse({ ...input, credentialId: null });
      const { plaintext } = await verifyModelConnection(actor, connect, signal);
      const credential = {
        provider: input.provider,
        credentialId: null,
        plaintext,
        modelId: input.modelId,
        signal,
        keepExistingDefault: true,
      };
      return {
        credential,
        prepared: await prepareModelCredential(deps, actor, credential, codexCatalog),
      };
    },
    writeModelKey: async (tx, actor, key) => {
      const row = await createImportedModelCredential(tx, actor, key.credential, key.prepared);
      return row && { id: row.id, secretId: row.secretId, provider: row.provider };
    },
    afterModelKey: (provider) =>
      (deps.providerCatalog ?? providerCatalogCache).invalidate(canonicalPiProviderId(provider)),
    prepareMcpServer,
    insertMcpServer,
    findBot: async (actor, botId) => (await repos.listBots(actor, { botId }))[0] ?? null,
    // Read when an import runs, from the settings the routine editor reads.
    get routineTriggers() {
      return {
        messageProviders: deps.messaging?.providers ?? [],
        email: Boolean(deps.env.inboundEmailDomain),
      };
    },
    assertRoutineSchedule,
    routineNextRunAt,
    routineRowData,
    announceRoutine,
    notifyThread: (threadId, seq) => deps.events.notify(threadId, seq),
    writeWorkspaceFiles: async (actor, botId, files) => {
      const bot = await repos.getBot(actor, botId);
      if (!bot.computer) throw new IsolationError();
      const computerMode = parseComputerMode(bot.computer.scope);
      const ctx = computerContext(actor, bot.id, "import");
      const runningRef =
        bot.computer.state === "running" && bot.computer.providerRef
          ? await wakeableComputerRef(deps.prisma, bot.computer)
          : null;
      for (const file of files) {
        const safe = isSafeWorkspaceImportPath(file.path);
        if (!safe || isCredentialWorkspacePath(safe) || looksLikeCredential(file.content)) {
          continue;
        }
        // Strictly confine imported files to this bot's own workspace directory.
        const storedPath =
          computerMode === "team" ? `${teamBotWorkspaceDirectory(bot.id)}/${safe}` : safe;
        // Write to a running sandbox before stored home so a concurrent checkpoint sees the file.
        if (runningRef) {
          await deps.sandbox.writeFile(
            runningRef,
            { path: storedPath, content: Buffer.from(file.content, "utf8") },
            ctx,
          );
        }
        await deps.home.writeFile(bot.computer.homeKey, storedPath, file.content, ctx);
      }
    },
    ...(groupRepos
      ? {
          createGroup: (actor, input) => groupRepos.createGroup(actor, input),
          listGroups: (actor) => groupRepos.listGroups(actor),
        }
      : {}),
    managedAppCatalog: (actor) => managedAppCatalog(deps.connectors, actor, "bots.import"),
  };
  return agentImportServices;
}
