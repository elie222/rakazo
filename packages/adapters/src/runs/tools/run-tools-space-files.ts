import { ATTACHMENT_MAX_BYTES, attachmentSizeLabel } from "@rakazo/contracts";
import { attachmentComputerPath, CARD_TITLE_ESCAPED_CHARACTERS, redactSecrets } from "@rakazo/core";
import { IsolationError, LISTED_ARTIFACT, querySpaceFiles } from "@rakazo/db";
import { resolveBotWorkspacePath } from "../../computers/screens/computer-support.js";
import { setFileShare } from "../../storage/file-shares.js";
import { SPACE_FILE_LIST_LIMIT } from "../../tools/builtin-files.tool-definition.js";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolCall, ToolHandlers } from "./run-tool-gate.js";
import type { ToolRequest } from "./run-tool-request.js";
import { computerUnavailableToolReason } from "./run-tool-selection.prompt.js";
import { recordComputerAction } from "./run-tools-computer.js";

const NOT_FOUND = "No file with this id in this Space.";

const FILE_LINK_CARDS: Record<string, { title: (name: string) => string; lines: string[] }> = {
  share_file_link: {
    title: (name) => `Make “${name}” a public download link?`,
    lines: ["Anyone with the link can download the newest version, without signing in."],
  },
  stop_file_link: {
    title: (name) => `Turn off the public link for “${name}”?`,
    lines: ["Anyone who already has the link can no longer download the file."],
  },
};

/**
 * The newest version of the file family an id names. The same files the Artifacts tab lists
 * (the whole Space, nothing hidden), found by the run's own Space, never by an id alone.
 */
async function findSpaceFile(ctx: RunContext, id: string) {
  const { prisma } = ctx.deps;
  const { spaceId } = ctx.run;
  const anchor = await prisma.artifact.findFirst({
    where: { id, spaceId, ...LISTED_ARTIFACT },
    select: { id: true, rootArtifactId: true },
  });
  if (!anchor) return null;
  const rootId = anchor.rootArtifactId ?? anchor.id;
  return prisma.artifact.findFirst({
    where: { spaceId, OR: [{ id: rootId }, { rootArtifactId: rootId }], ...LISTED_ARTIFACT },
    orderBy: { version: "desc" },
    select: { id: true, name: true, mimeType: true, size: true, version: true, storageKey: true },
  });
}

/**
 * Before a link is offered for approval: the card names the file, and a file that is not in this
 * Space is refused without a card. An approved replay is already resolved.
 */
export async function prepareFileShare(
  ctx: RunContext,
  request: ToolRequest,
): Promise<{ error: string } | undefined> {
  const card = FILE_LINK_CARDS[request.name];
  if (!card || request.nextApprovedTool === request.name) return undefined;
  const file = await findSpaceFile(ctx, String(request.args.artifact_id ?? ""));
  if (!file) return { error: NOT_FOUND };
  const name = redactSecrets(file.name, ctx.secrets).replace(
    new RegExp(CARD_TITLE_ESCAPED_CHARACTERS, "g"),
    "\\$&",
  );
  request.fleetSummary = { title: card.title(name), lines: card.lines };
  return undefined;
}

async function changeLink(ctx: RunContext, call: ToolCall, shared: boolean) {
  const { deps, run } = ctx;
  if (!deps.webOrigin) return call.finish({ error: "Download links are unavailable here." });
  try {
    const url = await setFileShare(
      { prisma: deps.prisma, secrets: deps.secretStore, webOrigin: deps.webOrigin },
      { spaceId: run.spaceId, userId: run.userId },
      { artifactId: String(call.args.artifact_id ?? ""), shared },
      ctx.context.signal,
    );
    return call.finish(shared ? { url } : { ok: true });
  } catch (error) {
    if (error instanceof IsolationError) return call.finish({ error: NOT_FOUND });
    throw error;
  }
}

/** Files in the run's Space that bots and people put there, and public links for them. */
export const spaceFileTools: ToolHandlers = {
  async list_space_files(ctx, call) {
    const { deps, run } = ctx;
    const query = typeof call.args.query === "string" ? call.args.query.trim() : "";
    const botId = typeof call.args.bot_id === "string" ? call.args.bot_id.trim() : "";
    const rows = await querySpaceFiles(deps.prisma, {
      spaceId: run.spaceId,
      botId: botId || null,
      nameContains: query || undefined,
      asOf: new Date(),
      take: SPACE_FILE_LIST_LIMIT + 1,
    });
    const shown = rows.slice(0, SPACE_FILE_LIST_LIMIT);
    const botIds = [...new Set(shown.flatMap((row) => (row.botId ? [row.botId] : [])))];
    const bots = await deps.prisma.bot.findMany({
      where: { spaceId: run.spaceId, id: { in: botIds } },
      select: { id: true, name: true },
    });
    const names = new Map(bots.map((bot) => [bot.id, bot.name]));
    return {
      files: shown.map((row) => ({
        id: row.familyId,
        name: row.name,
        type: row.mimeType,
        size: row.size,
        versions: Number(row.versionCount),
        madeBy: row.botId ? (names.get(row.botId) ?? null) : null,
        updatedAt: row.createdAt.toISOString(),
      })),
      ...(rows.length > shown.length ? { more: true } : {}),
    };
  },
  async open_space_file(ctx, call) {
    const { deps, bot, context } = ctx;
    // Before any read: obtaining a computer, or copying bytes into one, is the tool's whole job.
    if (ctx.computer.available === false)
      return { error: computerUnavailableToolReason(call.name) };
    if (!deps.artifacts) return { error: "File storage is unavailable." };
    const file = await findSpaceFile(ctx, String(call.args.artifact_id ?? ""));
    if (!file) return { error: NOT_FOUND };
    const limit = deps.maxUploadSizeBytes ?? ATTACHMENT_MAX_BYTES;
    if (file.size > limit) {
      return { error: `This file is over the ${attachmentSizeLabel(limit)} limit.` };
    }
    const bytes = await deps.artifacts.get(file.storageKey, context);
    const path = attachmentComputerPath(file.id, file.mimeType);
    ctx.computer.checkpoint.markDirty();
    await deps.sandbox.writeFile(
      await ctx.computer.get("tool", call.name),
      { path: resolveBotWorkspacePath(ctx.computer.mode, bot.id, path), content: bytes },
      context,
    );
    await recordComputerAction(ctx, call, "write_file", path, { bytes: bytes.byteLength });
    return { path, name: file.name, type: file.mimeType, size: file.size, version: file.version };
  },
  share_file_link: (ctx, call) => changeLink(ctx, call, true),
  stop_file_link: (ctx, call) => changeLink(ctx, call, false),
};
