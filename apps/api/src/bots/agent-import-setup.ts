import type { Actor, AgentImportSetupState } from "@rakazo/contracts";
import { mapConcurrent } from "@rakazo/core";
import { JsonColumnMismatchError, readJsonColumn, reportJsonColumnOnce } from "@rakazo/db";
import { z } from "zod";
import type { AgentImportServices } from "./agent-import.js";

/** What the setup checklist checks for each imported MCP server. */
const ImportRecordSchema = z.object({
  /**
   * `credentials`/`env`: names that need values before the server works (its checklist);
   * `unverifiable`: it also needs a program or local paths, which cannot be checked.
   */
  mcpServers: z.array(
    z.object({
      id: z.string(),
      credentials: z.array(z.string()).optional(),
      env: z.array(z.string()).optional(),
      unverifiable: z.boolean().optional(),
    }),
  ),
});
export type ImportRecord = z.infer<typeof ImportRecordSchema>;

/** Only the actor's own rows are read; unknown ids are not done. */
export async function agentImportSetupState(
  services: AgentImportServices,
  actor: Actor,
  input: { botId: string; providers: string[]; serverIds: string[]; routineIds: string[] },
): Promise<AgentImportSetupState> {
  const owner = { spaceId: actor.spaceId, userId: actor.userId };
  const db = services.prisma;
  const [servers, assigned, routines, imports] = await Promise.all([
    db.mcpServer.findMany({
      where: { ...owner, id: { in: input.serverIds } },
      select: { id: true, secretId: true },
    }),
    db.botMcpServer.findMany({
      where: { ...owner, botId: input.botId, serverId: { in: input.serverIds } },
      select: { serverId: true },
    }),
    db.routine.findMany({
      where: { botId: input.botId, id: { in: input.routineIds }, bot: owner },
      select: { id: true, active: true },
    }),
    db.agentImport.findMany({
      where: { ...owner, botId: input.botId },
      select: { id: true, created: true },
    }),
  ]);
  const needed = new Map(
    imports.flatMap((row) => {
      // Setup is judged against this checklist, so a record in another shape is rejected. Only
      // that import is left out: its servers read as not set up, and the others are judged.
      try {
        return readJsonColumn(
          ImportRecordSchema,
          row.created,
          { table: "agent_imports", column: "created", id: row.id },
          "reject",
        ).mcpServers.map((server) => [server.id, server] as const);
      } catch (error) {
        if (!(error instanceof JsonColumnMismatchError)) throw error;
        reportJsonColumnOnce(
          "An import's checklist cannot be read; its setup is not judged",
          error.row,
        );
        return [];
      }
    }),
  );
  const given = new Set(assigned.map((row) => row.serverId));
  const nonBlank = (value: string | undefined) => typeof value === "string" && value.trim() !== "";
  // Approval alone is not setup: every value the server was shown to need must be stored.
  const serverState = async (id: string): Promise<AgentImportSetupState["serverIds"][string]> => {
    const row = servers.find((server) => server.id === id);
    const need = needed.get(id);
    if (!row || !need || !Array.isArray(need.credentials) || !Array.isArray(need.env)) {
      return false;
    }
    if (need.unverifiable) return "unverifiable";
    if (!given.has(id)) return false;
    if (need.credentials.length === 0 && need.env.length === 0) return true;
    const values = row.secretId
      ? await services.mcpCredentialValues(actor, { id: row.id, secretId: row.secretId })
      : null;
    if (!values) return false;
    return (
      need.credentials.every((name) => nonBlank(values.headers[name])) &&
      need.env.every((name) => nonBlank(values.env[name]))
    );
  };
  const serverIds = [...new Set(input.serverIds)];
  const serverStates = Object.fromEntries(
    await mapConcurrent(serverIds, 8, async (id) => [id, await serverState(id)] as const),
  );
  const providers = [...new Set(input.providers)];
  const connected = await services.connectedProviders(actor, providers);
  return {
    providers: Object.fromEntries(providers.map((provider) => [provider, connected.has(provider)])),
    serverIds: serverStates,
    routineIds: Object.fromEntries(
      input.routineIds.map((id) => [id, routines.some((row) => row.id === id && row.active)]),
    ),
  };
}
