import type { AgentHomeStore } from "@rakazo/adapter-kit";
import { resolveBotWorkspacePath } from "@rakazo/adapters";
import type { Auth } from "@rakazo/auth";
import type { Actor, ExportManifest } from "@rakazo/contracts";
import {
  GROK_BOT_EXPORT_MAX_LENGTH,
  Id,
  RAKAZO_EXPORT_MAX_BYTES,
  resolveBotAvatarSet,
} from "@rakazo/contracts";
import {
  AGENT_IMPORT_ARCHIVE_LIMITS,
  ClientError,
  GrokBotExportError,
  RAKAZO_BOTS_EXPORT_MAX,
  rakazoBotExportPaths,
  readRakazoBotExport,
} from "@rakazo/core";
import { restoredAvatarColor } from "@rakazo/core/illustrated-avatar";
import type { PrismaClient } from "@rakazo/db";
import {
  accountDeactivated,
  createRepos,
  IsolationError,
  isPrivateBot,
  parseComputerMode,
  requireMembership,
  routineActorVisibleWhere,
  runAsTenant,
  runGeneratorAsTenant,
} from "@rakazo/db";
import type { Hono } from "hono";
import * as z from "zod";
import { zipStream } from "../account/account-export.js";
import { actorFromMembership } from "../auth/request-session.js";
import { exportBudget } from "../http/export-budget.js";
import { requestBodyLimit } from "../http/request-body-limit.js";
import { exportMessagePages } from "../threads/thread-message-pages.js";

const EXPORT_MESSAGE_PAGE_SIZE = 500;

type ExportDeps = { prisma: PrismaClient; home: Pick<AgentHomeStore, "exportHome"> };
type ExportedBot = Awaited<ReturnType<ReturnType<typeof createRepos>["getBot"]>>;

/** A bot that would not fit in one export file the import takes. */
class BotExportTooLargeError extends ClientError {
  constructor() {
    super("UNPROCESSABLE_CONTENT", "Too large to export", "not_exported");
  }
}

/** Bots a check pass found too large to export, by name, for the person to untick. */
class BotsNotExportedError extends ClientError {
  constructor(readonly tooLarge: string[]) {
    super("UNPROCESSABLE_CONTENT", "Too large to export", "not_exported", {
      details: { tooLarge },
    });
  }
}

/**
 * A bot's Export: its setup, memory, routines, own workspace files and chat history. With
 * `maxBytes`, a workspace file larger than that is never read and refuses the bot.
 */
export async function exportBotManifest(
  deps: ExportDeps,
  actor: Actor,
  bot: ExportedBot,
  { signal, maxBytes = RAKAZO_EXPORT_MAX_BYTES }: { signal?: AbortSignal; maxBytes?: number } = {},
): Promise<ExportManifest> {
  if (!bot.thread || !bot.computer) throw new IsolationError();
  const homeKey = bot.computer.homeKey;
  const computerMode = parseComputerMode(bot.computer.scope);
  const where = { botId: bot.id, spaceId: actor.spaceId };
  const exportContext = {
    operationId: "export",
    traceId: "export",
    spaceId: actor.spaceId,
    userId: actor.userId,
    signal: signal ?? new AbortController().signal,
  };
  const spend = exportBudget(maxBytes, () => new BotExportTooLargeError());
  const memory = await exportRows(
    (page) =>
      deps.prisma.memoryDocument.findMany({
        ...page,
        where,
        select: { id: true, path: true, content: true },
      }),
    spend,
    signal,
  );
  const routines = await exportRows(
    (page) =>
      deps.prisma.routine.findMany({
        ...page,
        where: { ...where, AND: [routineActorVisibleWhere(actor.userId)] },
        select: { id: true, name: true, prompt: true, crons: true, timezone: true },
      }),
    spend,
    signal,
  );
  const files: ExportManifest["files"] = [];
  if (!isPrivateBot(bot)) {
    const directory = resolveBotWorkspacePath(computerMode, bot.id, "");
    for await (const file of deps.home.exportHome(homeKey, exportContext, {
      directory,
      skipHidden: true,
      maxFileBytes: maxBytes,
      onOversizedFile: () => {
        throw new BotExportTooLargeError();
      },
    })) {
      signal?.throwIfAborted();
      const entry = exportFile(file.path, file.content);
      spend(entry);
      files.push(entry);
    }
  }
  const pages = [];
  for await (const page of exportMessagePages(
    deps.prisma,
    bot.thread.id,
    EXPORT_MESSAGE_PAGE_SIZE,
    { includePeerRuns: true, signal },
  )) {
    for (const message of page) spend(message);
    pages.push(page);
  }
  const history = pages.reverse().flat();
  return {
    version: 1 as const,
    exportedAt: new Date().toISOString(),
    bot: {
      name: bot.name,
      description: bot.description,
      instructions: bot.instructions,
      color: restoredAvatarColor(bot),
      avatarSet: resolveBotAvatarSet(bot.avatarSet),
    },
    memory,
    routines,
    files,
    history,
  };
}

async function exportRows<T extends { id: string }>(
  read: (page: {
    take: number;
    orderBy: { id: "asc" };
    cursor?: { id: string };
    skip?: number;
  }) => Promise<T[]>,
  spend: (row: unknown) => void,
  signal?: AbortSignal,
) {
  const rows = [];
  const take = 64;
  let cursor: { id: string } | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const page = await read({ take, orderBy: { id: "asc" }, ...(cursor && { cursor, skip: 1 }) });
    for (const { id, ...row } of page) {
      spend(row);
      rows.push(row);
      cursor = { id };
    }
    if (page.length < take) return rows;
  }
}

/** Valid UTF-8 stays readable text; anything else is base64 so the bytes survive the JSON. */
function exportFile(path: string, content: Uint8Array): ExportManifest["files"][number] {
  try {
    return {
      path,
      content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content),
    };
  } catch {
    return { path, content: Buffer.from(content).toString("base64"), encoding: "base64" };
  }
}

const encoder = new TextEncoder();
const BOT_ID_MAX_LENGTH = 64;
const ExportBotsInput = z.object({
  botIds: z.array(Id.max(BOT_ID_MAX_LENGTH)).min(1).max(RAKAZO_BOTS_EXPORT_MAX),
});
const ExportGrant = ExportBotsInput.extend({ userId: Id, spaceId: Id });
/** A zip's own headers and directory, per entry, besides its name. */
const ZIP_ENTRY_OVERHEAD_BYTES = 128;
/** As a bot's Export file holds it. */
function exportJson(manifest: ExportManifest): Uint8Array {
  return encoder.encode(JSON.stringify(manifest, null, 2));
}

/** Whether Import an agent takes this export as a bot rather than refusing it as too large. */
function importable(json: Uint8Array): boolean {
  if (json.length > RAKAZO_EXPORT_MAX_BYTES) return false;
  try {
    const sent = JSON.stringify(readRakazoBotExport(new TextDecoder().decode(json)));
    return sent.length <= GROK_BOT_EXPORT_MAX_LENGTH;
  } catch (error) {
    if (error instanceof GrokBotExportError) return false;
    throw error;
  }
}

/** The bots of the actor's Space, in the order asked; null when any is not one. */
async function spaceBots(
  prisma: PrismaClient,
  actor: Actor,
  botIds: readonly string[],
): Promise<ExportedBot[] | null> {
  const repos = createRepos(prisma);
  const bots: ExportedBot[] = [];
  try {
    for (const id of new Set(botIds)) {
      const bot = await repos.getBot(actor, id);
      if (!bot.thread || !bot.computer) throw new IsolationError();
      bots.push(bot);
    }
  } catch (error) {
    if (error instanceof IsolationError) return null;
    throw error;
  }
  return bots;
}

/**
 * A bot's export entries, one at a time, each named and within what the import can still take.
 * A bot too large to export is an entry with the refusal; any other failure ends the export.
 */
async function* botExports(
  deps: ExportDeps,
  actor: Actor,
  bots: readonly ExportedBot[],
  signal: AbortSignal,
): AsyncGenerator<{ bot: ExportedBot; path: string; data: Uint8Array | BotExportTooLargeError }> {
  const paths = rakazoBotExportPaths(bots.map((bot) => bot.name));
  let room = AGENT_IMPORT_ARCHIVE_LIMITS.archiveBytes;
  for (const [index, bot] of bots.entries()) {
    const path = paths[index]!;
    const overhead = ZIP_ENTRY_OVERHEAD_BYTES + 2 * encoder.encode(path).length;
    let data: Uint8Array;
    try {
      const manifest = await exportBotManifest(deps, actor, bot, {
        signal,
        maxBytes: Math.min(RAKAZO_EXPORT_MAX_BYTES, room - overhead),
      });
      data = exportJson(manifest);
      // Checked by the import's own rules, so it never refuses what was exported.
      if (data.length + overhead > room || !importable(data)) throw new BotExportTooLargeError();
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof BotExportTooLargeError)) throw error;
      yield { bot, path, data: error };
      continue;
    }
    room -= data.length + overhead;
    yield { bot, path, data };
  }
}

/** One pass that keeps nothing; refuses with every bot that would not come out, by name. */
async function checkBots(
  deps: ExportDeps,
  actor: Actor,
  bots: readonly ExportedBot[],
  signal: AbortSignal,
): Promise<void> {
  const tooLarge: string[] = [];
  for await (const { bot, data } of botExports(deps, actor, bots, signal)) {
    if (data instanceof BotExportTooLargeError) tooLarge.push(bot.name);
  }
  if (tooLarge.length) throw new BotsNotExportedError(tooLarge);
}

/**
 * `POST /api/bots/export` with `{ botIds }` builds each of those bots of the request's Space in
 * turn, keeping nothing, and answers the bots that cannot be exported by name or a one-time
 * token. `GET /api/bots/export?token=`, on any server, builds them again as that member and
 * streams the .zip, as the account export does.
 */
export function mountBotsExportRoute(
  app: Hono,
  deps: ExportDeps & {
    auth: Pick<Auth, "issueBotsExportToken" | "consumeBotsExportToken">;
    sessionActor: (request: Request) => Promise<Actor | null>;
  },
): void {
  const headers = { "cache-control": "no-store" };
  const bodyLimit = requestBodyLimit(RAKAZO_BOTS_EXPORT_MAX * (BOT_ID_MAX_LENGTH + 3) + 64);
  app.post("/api/bots/export", bodyLimit, async (c) => {
    const actor = await deps.sessionActor(c.req.raw);
    if (!actor) return c.json({ error: "Unauthorized" }, 401, headers);
    // A non-simple content type keeps cross-site form posts out.
    if (c.req.header("content-type")?.split(";")[0]?.trim() !== "application/json")
      return c.json({ error: "Send the bots as application/json." }, 415, headers);
    let sent: unknown;
    try {
      sent = await c.req.json();
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    const input = ExportBotsInput.safeParse(sent);
    if (!input.success) return c.json({ error: "Invalid request" }, 400, headers);
    const tenant = { spaceId: actor.spaceId, userId: actor.userId };
    const found = await runAsTenant(tenant, async () => {
      const bots = await spaceBots(deps.prisma, actor, input.data.botIds);
      if (bots) await checkBots(deps, actor, bots, c.req.raw.signal);
      return Boolean(bots);
    });
    if (!found) return c.json({ error: "Not found" }, 404, headers);
    const token = await deps.auth.issueBotsExportToken(
      JSON.stringify({ ...tenant, botIds: input.data.botIds }),
    );
    return c.json({ token }, 200, headers);
  });
  app.get("/api/bots/export", async (c) => {
    const expired = () => c.text("Export link expired", 410, headers);
    const granted = await deps.auth.consumeBotsExportToken(c.req.query("token") ?? "");
    const grant = granted ? ExportGrant.safeParse(JSON.parse(granted)) : null;
    if (!grant?.success) return expired();
    const { userId, spaceId, botIds } = grant.data;
    const user = await deps.prisma.user.findUnique({ where: { id: userId } });
    // Someone who has since left the Space, or whose account was deactivated, gets nothing.
    if (!user || (await accountDeactivated(deps.prisma, userId))) return expired();
    const actor = await actorFromMembership(requireMembership(deps.prisma, user, spaceId));
    // A Space paused or being deleted since the link was issued gets nothing.
    const space = await deps.prisma.space.findUnique({
      where: { id: spaceId },
      select: { pausedAt: true, deletingAt: true },
    });
    if (!actor || !space || space.pausedAt || space.deletingAt) return expired();
    const tenant = { spaceId, userId };
    const bots = await runAsTenant(tenant, () => spaceBots(deps.prisma, actor, botIds));
    if (!bots) return expired();
    const signal = c.req.raw.signal;
    async function* files() {
      // A bot that grew past its limit since the check ends the download, as the account
      // export does at its own limit.
      for await (const { path, data } of botExports(deps, actor!, bots!, signal)) {
        if (data instanceof Error) throw data;
        // The import checks how far a large entry inflates, so one that large is stored.
        yield {
          path,
          data: [data],
          store: data.length > AGENT_IMPORT_ARCHIVE_LIMITS.ratioCheckedBytes,
        };
      }
    }
    const zip = zipStream(runGeneratorAsTenant(tenant, files()), {
      signal,
      maxBytes: AGENT_IMPORT_ARCHIVE_LIMITS.archiveBytes,
      event: "bots.export",
    });
    return new Response(zip, {
      headers: {
        ...headers,
        "content-type": "application/zip",
        "content-disposition": `attachment; filename="rakazo-bots-${new Date().toISOString().slice(0, 10)}.zip"`,
      },
    });
  });
}
