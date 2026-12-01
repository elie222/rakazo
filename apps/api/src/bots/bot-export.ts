import type { AgentHomeStore } from "@rakazo/adapter-kit";
import { resolveBotWorkspacePath } from "@rakazo/adapters";
import type { Auth } from "@rakazo/auth";
import type { Actor, ExportManifest } from "@rakazo/contracts";
import { GROK_BOT_EXPORT_MAX_LENGTH, Id, resolveBotAvatarSet } from "@rakazo/contracts";
import {
  AGENT_IMPORT_ARCHIVE_LIMITS,
  GrokBotExportError,
  RAKAZO_BOT_EXPORT_MAX_BYTES,
  RAKAZO_BOTS_EXPORT_MAX,
  rakazoBotExportPaths,
  readRakazoBotExport,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  accountDeactivated,
  createRepos,
  IsolationError,
  parseComputerMode,
  requireMembership,
  runAsTenant,
  runGeneratorAsTenant,
} from "@rakazo/db";
import type { Hono } from "hono";
import * as z from "zod";
import { zipStream } from "../account/account-export.js";
import { actorFromMembership } from "../auth/request-session.js";
import { requestBodyLimit } from "../http/request-body-limit.js";
import { loadAllMessages } from "../threads/thread-message-pages.js";

const EXPORT_MESSAGE_PAGE_SIZE = 500;

type ExportDeps = { prisma: PrismaClient; home: Pick<AgentHomeStore, "exportHome"> };
type ExportedBot = Awaited<ReturnType<ReturnType<typeof createRepos>["getBot"]>>;

/** What a bot's export read went past its budget. */
export class BotExportTooLargeError extends Error {}

/**
 * Stops a bot's export once what it has read could no longer fit in one export file. A text is
 * charged its UTF-8 size, which is never more than its size in the file.
 */
export class ExportBudget {
  private used = 0;
  /** Stops this bot's other reads once one of them refuses or fails. */
  readonly stop = new AbortController();
  readonly signal: AbortSignal;
  constructor(
    readonly bytes: number,
    request: AbortSignal,
  ) {
    this.signal = AbortSignal.any([request, this.stop.signal]);
  }

  take(text: string) {
    this.signal.throwIfAborted();
    this.used += Buffer.byteLength(text, "utf8");
    if (this.used > this.bytes) throw new BotExportTooLargeError();
  }

  room() {
    return this.bytes - this.used;
  }

  refuse(): never {
    throw new BotExportTooLargeError();
  }

  /**
   * All of a bot's reads; on the first that refuses or fails the others are stopped, and all
   * have settled, their cleanup done, before it is thrown.
   */
  async all<T extends readonly unknown[]>(reads: { [K in keyof T]: Promise<T[K]> }): Promise<T> {
    let first: { error: unknown } | undefined;
    const settled = await Promise.allSettled(
      reads.map((read) =>
        read.catch((error: unknown) => {
          first ??= { error };
          this.stop.abort();
          throw error;
        }),
      ),
    );
    if (first) throw first.error;
    return settled.map(
      (result) => (result as PromiseFulfilledResult<unknown>).value,
    ) as unknown as T;
  }
}

/**
 * A bot's Export: its setup, memory, routines, own workspace files and chat history. With a
 * `budget`, reading stops as soon as the export would be larger.
 */
export async function exportBotManifest(
  deps: ExportDeps,
  actor: Actor,
  bot: ExportedBot,
  budget?: ExportBudget,
): Promise<ExportManifest> {
  if (!bot.thread || !bot.computer) throw new IsolationError();
  const homeKey = bot.computer.homeKey;
  const computerMode = parseComputerMode(bot.computer.scope);
  const exportContext = {
    operationId: "export",
    traceId: "export",
    spaceId: actor.spaceId,
    userId: actor.userId,
    signal: budget?.signal ?? new AbortController().signal,
  };
  const reads = [
    deps.prisma.memoryDocument
      .findMany({ where: { botId: bot.id, spaceId: actor.spaceId } })
      .then((documents) => {
        for (const document of documents) budget?.take(document.content);
        return documents;
      }),
    exportRoutines(deps.prisma, actor, bot, budget),
    (async () => {
      const exported: ExportManifest["files"] = [];
      const directory = resolveBotWorkspacePath(computerMode, bot.id, "");
      // Root dotfiles contain computer state rather than portable bot files.
      for await (const file of deps.home.exportHome(homeKey, exportContext, {
        directory,
        skipHidden: true,
        // A file too large for the budget is never read whole, and refuses the bot.
        ...(budget && {
          signal: budget.signal,
          maxFileBytes: budget.bytes,
          onOversizedFile: () => {
            throw new BotExportTooLargeError();
          },
        }),
      })) {
        const entry = exportFile(file.path, file.content);
        budget?.take(entry.content);
        exported.push(entry);
      }
      return exported;
    })(),
    loadAllMessages(
      deps.prisma,
      bot.thread.id,
      EXPORT_MESSAGE_PAGE_SIZE,
      budget && {
        room: () => budget.room(),
        take: (page) => budget.take(JSON.stringify(page)),
        refuse: () => budget.refuse(),
      },
    ),
  ] as const;
  const [memory, routines, files, history] = await (budget
    ? budget.all(reads)
    : Promise.all(reads));
  return {
    version: 1 as const,
    exportedAt: new Date().toISOString(),
    bot: {
      name: bot.name,
      description: bot.description,
      instructions: bot.instructions,
      color: bot.color,
      avatarSet: resolveBotAvatarSet(bot.avatarSet),
    },
    memory: memory.map((m) => ({ path: m.path, content: m.content })),
    routines,
    files,
    history,
  };
}

/**
 * A bot's routines as its export holds them. With a `budget`, what they hold as stored is checked
 * first, so routines that could not fit are refused before any is read.
 */
async function exportRoutines(
  prisma: PrismaClient,
  actor: Actor,
  bot: ExportedBot,
  budget?: ExportBudget,
): Promise<ExportManifest["routines"]> {
  const where = { botId: bot.id, spaceId: actor.spaceId };
  if (budget) {
    // Each field's JSON text, as the export writes it.
    const [stored] = await prisma.$queryRaw<{ bytes: number }[]>`
      SELECT coalesce(sum(octet_length(to_json(name)::text) + octet_length(to_json(prompt)::text)
        + octet_length(to_json(crons)::text) + octet_length(to_json(timezone)::text)), 0)::float8
        AS bytes
      FROM routines WHERE "botId" = ${where.botId} AND "spaceId" = ${where.spaceId}`;
    if ((stored?.bytes ?? 0) > budget.room()) budget.refuse();
  }
  const rows = await prisma.routine.findMany({
    where,
    select: { name: true, prompt: true, crons: true, timezone: true },
  });
  return rows.map(({ name, prompt, crons, timezone }) => {
    const routine = { name, prompt, crons, timezone };
    budget?.take(JSON.stringify(routine));
    return routine;
  });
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
  if (json.length > RAKAZO_BOT_EXPORT_MAX_BYTES) return false;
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
    const budget = new ExportBudget(Math.min(RAKAZO_BOT_EXPORT_MAX_BYTES, room - overhead), signal);
    let data: Uint8Array;
    try {
      data = exportJson(await exportBotManifest(deps, actor, bot, budget));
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

/** Every bot that would not come out, by name, from one pass that keeps nothing. */
async function refusedBots(
  deps: ExportDeps,
  actor: Actor,
  bots: readonly ExportedBot[],
  signal: AbortSignal,
) {
  const tooLarge: string[] = [];
  for await (const { bot, data } of botExports(deps, actor, bots, signal)) {
    if (data instanceof BotExportTooLargeError) tooLarge.push(bot.name);
  }
  return { tooLarge };
}

/** How long one member's export may hold their slot, so one that never ends cannot block them. */
const EXPORT_SLOT_MS = 10 * 60_000;

/** One export at a time for each member on this server, each held until released or too long. */
function exportSlots() {
  const held = new Map<string, symbol>();
  return (userId: string): (() => void) | null => {
    if (held.has(userId)) return null;
    const slot = Symbol(userId);
    held.set(userId, slot);
    const release = () => {
      clearTimeout(timer);
      // A slot taken again after this one expired is the next export's.
      if (held.get(userId) === slot) held.delete(userId);
    };
    const timer = setTimeout(release, EXPORT_SLOT_MS);
    timer.unref?.();
    return release;
  };
}

/** `body`, calling `release` once it ends, fails or is cancelled. */
function releasing(body: ReadableStream<Uint8Array>, release: () => void) {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (!done) return controller.enqueue(value);
        release();
        controller.close();
      } catch (error) {
        release();
        throw error;
      }
    },
    async cancel(reason) {
      release();
      await reader.cancel(reason);
    },
  });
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
  // A check pass or download builds every chosen bot, so each member runs one at a time.
  const takeSlot = exportSlots();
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
    const release = takeSlot(actor.userId);
    if (!release) return c.json({ error: "Export in progress" }, 429, headers);
    try {
      const refused = await runAsTenant(tenant, async () => {
        const bots = await spaceBots(deps.prisma, actor, input.data.botIds);
        return bots && refusedBots(deps, actor, bots, c.req.raw.signal);
      });
      if (!refused) return c.json({ error: "Not found" }, 404, headers);
      if (refused.tooLarge.length)
        return c.json({ error: "Not exported", ...refused }, 422, headers);
      const token = await deps.auth.issueBotsExportToken(
        JSON.stringify({ ...tenant, botIds: input.data.botIds }),
      );
      return c.json({ token }, 200, headers);
    } finally {
      release();
    }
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
    if (!actor) return expired();
    const tenant = { spaceId, userId };
    const bots = await runAsTenant(tenant, () => spaceBots(deps.prisma, actor, botIds));
    if (!bots) return expired();
    const release = takeSlot(userId);
    if (!release) return c.text("Export in progress", 429, headers);
    const signal = c.req.raw.signal;
    signal.addEventListener("abort", release, { once: true });
    async function* files() {
      // A bot that grew past its limit since the check ends the download, as the account
      // export does at its own limit.
      for await (const { path, data } of botExports(deps, actor!, bots!, signal)) {
        if (data instanceof Error) throw data;
        // The import checks how far an entry inflates only past 1 MiB, so one that large is stored.
        yield { path, data: [data], store: data.length > 1024 * 1024 };
      }
    }
    const zip = zipStream(runGeneratorAsTenant(tenant, files()), {
      signal,
      maxBytes: AGENT_IMPORT_ARCHIVE_LIMITS.archiveBytes,
      event: "bots.export",
    });
    // A download never read, nor ended by its client, still frees the slot when it expires.
    return new Response(releasing(zip, release), {
      headers: {
        ...headers,
        "content-type": "application/zip",
        "content-disposition": `attachment; filename="rakazo-bots-${new Date().toISOString().slice(0, 10)}.zip"`,
      },
    });
  });
}
