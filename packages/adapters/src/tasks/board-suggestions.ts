import { createHash } from "node:crypto";
import type {
  AdapterContext,
  ConnectorCall,
  ConnectorProvider,
  ConnectorTool,
  JobPublisher,
} from "@rakazo/adapter-kit";
import type { BoardSuggestionConfig, BoardSuggestionResolve, LabFeature } from "@rakazo/contracts";
import {
  BOARD_SUGGESTION_INTERVAL_MS,
  BOARD_SUGGESTION_NONCE,
  BOARD_SUGGESTION_RETENTION_MS,
  BoardSuggestionDraft,
  MAX_BOARD_SUGGESTIONS,
  TICKET_COMPLETED_STATUSES,
} from "@rakazo/contracts";
import { batchActions, ClientError, connectorKindFromToolName } from "@rakazo/core";
import type { BoardSuggestion, BoardSuggestionPlan, PrismaClient } from "@rakazo/db";
import { allocateTicketNumber, ensureBoard, toTicketDto } from "@rakazo/db";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import type { TicketChangeNotifier } from "./ticket-changes.js";
import { queueTicketAssignment } from "./ticket-wake.js";

type Scope = { spaceId: string; userId: string };
type Deps = { prisma: PrismaClient; onTicketChange?: TicketChangeNotifier };
const MAX_PENDING = 30;

export function suggestionFingerprint(draft: Pick<BoardSuggestionDraft, "sourceKey" | "kind">) {
  return createHash("sha256")
    .update(JSON.stringify([draft.kind, draft.sourceKey.trim()]))
    .digest("hex");
}

function toSuggestion(row: BoardSuggestion) {
  const { sourceKey: _sourceKey, ...draft } = BoardSuggestionDraft.parse(row.proposal);
  return {
    ...draft,
    id: row.id,
    botId: row.botId,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
  };
}

export function suggestionConfig(row: BoardSuggestionPlan | null): BoardSuggestionConfig | null {
  return row && { botId: row.botId, enabled: row.enabled, connectionIds: row.connectionIds };
}

export async function listBoardSuggestions(prisma: PrismaClient, scope: Scope, now = new Date()) {
  const rows = await prisma.boardSuggestion.findMany({
    where: {
      ...scope,
      status: "pending",
      expiresAt: { gt: now },
      OR: [{ snoozedUntil: null }, { snoozedUntil: { lte: now } }],
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: MAX_PENDING,
  });
  return rows.map(toSuggestion);
}

export async function configureBoardSuggestions(
  prisma: PrismaClient,
  scope: Scope,
  input: BoardSuggestionConfig,
) {
  const current = await prisma.boardSuggestionPlan.findUnique({ where: { spaceId_userId: scope } });
  if (!input.enabled) {
    if (!current) return null;
    return suggestionConfig(
      await prisma.boardSuggestionPlan.update({
        where: { id: current.id },
        data: { enabled: false, nextScanAt: null },
      }),
    );
  }
  const bot = await prisma.bot.findFirst({
    where: { id: input.botId, ...scope, archivedAt: null, conversationMode: "private" },
    select: { id: true },
  });
  if (!bot) throw new ClientError("BAD_REQUEST", "Choose your own bot with private conversations.");
  const connectionIds = [...new Set(input.connectionIds)];
  const allowed = await prisma.connection.count({
    where: { id: { in: connectionIds }, ...scope, organizationId: null, status: "connected" },
  });
  if (allowed !== connectionIds.length)
    throw new ClientError("BAD_REQUEST", "A selected connection is no longer available.");
  const nextScanAt = current?.enabled && current.nextScanAt ? current.nextScanAt : new Date();
  const data = { botId: bot.id, connectionIds, enabled: true, nextScanAt };
  return suggestionConfig(
    await prisma.boardSuggestionPlan.upsert({
      where: { spaceId_userId: scope },
      create: { ...scope, ...data },
      update: data,
    }),
  );
}

/** Every scan rechecks the owner, bot, selected account and privacy mode. */
export async function activeSuggestionPlan(
  prisma: PrismaClient,
  scope: Scope & { botId: string },
  nonce?: string | null,
) {
  const plan = await prisma.boardSuggestionPlan.findFirst({
    where: {
      ...scope,
      enabled: true,
      bot: {
        archivedAt: null,
        conversationMode: "private",
        userId: scope.userId,
        spaceId: scope.spaceId,
      },
      member: { space: { pausedAt: null, deletingAt: null } },
    },
  });
  return plan && (!nonce || nonce === suggestionRunNonce(plan)) ? plan : null;
}

export function suggestionRunNonce(plan: Pick<BoardSuggestionPlan, "id" | "updatedAt">) {
  return `${BOARD_SUGGESTION_NONCE}:${plan.id}:${plan.updatedAt.getTime()}`;
}

type SelectedConnection = { id: string; connectorId: string; externalId: string };

function sourceMatches(name: string, selected: readonly SelectedConnection[]) {
  const kind = connectorKindFromToolName(
    name,
    selected.map((row) => row.externalId),
  );
  return selected.some((row) => row.externalId.toLowerCase() === kind.toLowerCase());
}

export function suggestionConnectorCandidate(
  tool: ConnectorTool,
  selected: readonly SelectedConnection[],
): boolean {
  const route = tool.route;
  if (
    !route ||
    (route.resourceId && !route.connectionId) ||
    !selected.some((row) => row.connectorId === route.connectorId)
  )
    return false;
  if (route.connectionId && !selected.some((row) => row.id === route.connectionId)) return false;
  if (
    tool.toolDiscovery === true ||
    tool.batch ||
    route.toolName === "__catalog_execute" ||
    route.toolName === "__catalog_search" ||
    route.toolName === "__catalog_load"
  )
    return true;
  return Boolean(route.connectionId) || sourceMatches(route.toolName, selected);
}

/** The model's selected tool is not an authorization boundary: inspect the provider-resolved
 * action, including every member of a batch, before it reaches execution. */
export async function suggestionConnectorAllowed(
  tool: ConnectorTool,
  call: ConnectorCall,
  context: AdapterContext,
  connector: ConnectorProvider | undefined,
): Promise<boolean> {
  const selected = context.connectedConnections ?? [];
  const route = call.route;
  if (
    !route ||
    !suggestionConnectorCandidate(tool, selected) ||
    route.connectorId !== tool.route?.connectorId ||
    route.connectionId !== tool.route?.connectionId ||
    route.toolName !== tool.route?.toolName ||
    route.resourceId !== tool.route?.resourceId ||
    route.resourceRevision !== tool.route?.resourceRevision ||
    tool.outgoingDraft ||
    tool.explicitApproval
  )
    return false;
  if (tool.toolDiscovery === true && !tool.batch && tool.readOnly !== false) return true;
  if (!tool.batch && (route.toolName === "__catalog_search" || route.toolName === "__catalog_load"))
    return true;
  if (tool.batch) {
    if (tool.readOnly === false || tool.batch.approvalScope || !connector?.declaredReads)
      return false;
    const batch = batchActions(tool.batch, call.args);
    if (
      !batch.complete ||
      !batch.actions.length ||
      !batch.actions.every((action) => sourceMatches(action, selected))
    )
      return false;
    try {
      const reads = await connector.declaredReads(call, batch.actions, context);
      return batch.actions.every((name) => reads.has(name));
    } catch {
      return false;
    }
  }
  return (
    tool.readOnlyVetted === true &&
    tool.readOnly === true &&
    (Boolean(route.connectionId) || sourceMatches(route.toolName, selected))
  );
}

export async function saveBoardSuggestion(
  deps: Deps,
  scope: Scope & { botId: string },
  raw: unknown,
  nonce: string | null,
  now = new Date(),
) {
  const parsed = BoardSuggestionDraft.safeParse(raw);
  if (!parsed.success) return { error: "Provide a concrete suggestion, source and reason." };
  const draft = parsed.data;
  if (draft.dueAt && new Date(draft.dueAt) <= now)
    return { error: "The proposed deadline has already passed." };
  const fingerprint = suggestionFingerprint(draft);
  const result = await deps.prisma.$transaction(async (tx) => {
    // One member's plan serializes quota and deduplication checks across simultaneous retries.
    const rows = await tx.$queryRaw<
      Array<{ id: string }>
    >`SELECT id FROM board_suggestion_plans WHERE "spaceId" = ${scope.spaceId} AND "userId" = ${scope.userId} AND "botId" = ${scope.botId} AND enabled FOR UPDATE`;
    if (!rows.length) return { error: "Board suggestions are disabled." };
    const plan = await tx.boardSuggestionPlan.findUniqueOrThrow({ where: { id: rows[0]!.id } });
    if (!nonce || suggestionRunNonce(plan) !== nonce)
      return { error: "Board suggestions were changed." };
    const bot = await tx.bot.findFirst({
      where: {
        id: scope.botId,
        userId: scope.userId,
        spaceId: scope.spaceId,
        archivedAt: null,
        conversationMode: "private",
      },
      select: { id: true },
    });
    if (!bot) return { error: "The private bot is no longer available." };
    const member = { spaceId: scope.spaceId, userId: scope.userId };
    const existing = await tx.boardSuggestion.findUnique({
      where: { spaceId_userId_fingerprint: { ...member, fingerprint } },
    });
    if (existing) return { saved: false, reason: "Already suggested." };
    const pending = await tx.boardSuggestion.findMany({
      where: { ...member, status: "pending", expiresAt: { gt: now } },
      take: MAX_PENDING,
    });
    if (
      pending.length >= MAX_PENDING ||
      pending.some(
        (row) =>
          BoardSuggestionDraft.parse(row.proposal).title.toLowerCase() ===
          draft.title.toLowerCase(),
      )
    )
      return { saved: false, reason: "Already suggested or inbox full." };
    const today = await tx.boardSuggestion.count({
      where: {
        ...member,
        createdAt: { gt: new Date(now.getTime() - BOARD_SUGGESTION_INTERVAL_MS) },
      },
    });
    if (today >= MAX_BOARD_SUGGESTIONS)
      return { saved: false, reason: "Daily suggestion limit reached." };
    const duplicate = await tx.ticket.findFirst({
      where: {
        spaceId: scope.spaceId,
        title: { equals: draft.title, mode: "insensitive" },
        archivedAt: null,
        status: { notIn: [...TICKET_COMPLETED_STATUSES] },
      },
      select: { id: true },
    });
    if (duplicate) return { saved: false, reason: "An open task already exists." };
    await tx.boardSuggestion.create({
      data: {
        ...scope,
        fingerprint,
        proposal: draft,
        expiresAt: new Date(
          Math.min(
            now.getTime() + BOARD_SUGGESTION_RETENTION_MS,
            draft.dueAt ? new Date(draft.dueAt).getTime() : Number.POSITIVE_INFINITY,
          ),
        ),
      },
    });
    return { saved: true };
  });
  if (result.saved && deps.onTicketChange) {
    const board = await ensureBoard(deps.prisma, scope.spaceId);
    await deps.onTicketChange({
      spaceId: scope.spaceId,
      boardId: board.id,
      ticketId: "",
      assigneeBotId: null,
      wakeAssignee: false,
    });
  }
  return result;
}

/** Acceptance creates exactly one ordinary Board task, even if two devices accept at once. */
export async function resolveBoardSuggestion(
  deps: Deps & { jobs: JobPublisher; deploymentLabs?: readonly LabFeature[] },
  scope: Scope,
  input: BoardSuggestionResolve,
  now = new Date(),
) {
  const board = await ensureBoard(deps.prisma, scope.spaceId);
  const result = await deps.prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<
      Array<{ id: string }>
    >`SELECT id FROM board_suggestions WHERE id = ${input.id} AND "spaceId" = ${scope.spaceId} AND "userId" = ${scope.userId} FOR UPDATE`;
    if (!rows.length) throw new ClientError("NOT_FOUND", "Suggestion not found.");
    const row = await tx.boardSuggestion.findUniqueOrThrow({ where: { id: input.id } });
    if (row.status === "accepted" && input.action === "accept" && row.ticketId) {
      const ticket = await tx.ticket.findFirst({
        where: { id: row.ticketId, spaceId: scope.spaceId },
      });
      if (ticket) return { ticket: toTicketDto(ticket, board.ticketPrefix), runId: null };
    }
    if (
      row.status !== "pending" ||
      row.expiresAt <= now ||
      (row.snoozedUntil && row.snoozedUntil > now)
    )
      throw new ClientError("BAD_REQUEST", "This suggestion is no longer available.");
    if (input.action !== "accept") {
      await tx.boardSuggestion.update({
        where: { id: row.id },
        data:
          input.action === "dismiss"
            ? { status: "dismissed" }
            : { snoozedUntil: new Date(now.getTime() + input.hours * 60 * 60 * 1000) },
      });
      return { ticket: null, runId: null };
    }
    const assignee = input.assigneeBotId
      ? await tx.bot.findFirst({
          where: {
            id: input.assigneeBotId,
            ...scope,
            archivedAt: null,
            conversationMode: "shared",
          },
          select: { id: true },
        })
      : null;
    if (input.assigneeBotId && !assignee)
      throw new ClientError("BAD_REQUEST", "Choose your own active shared bot.");
    const draft = BoardSuggestionDraft.parse(row.proposal);
    const source =
      draft.sourceUrl && !draft.sourceUrl.includes("?") ? draft.sourceUrl : draft.sourceLabel;
    const description = [
      input.description ?? draft.description,
      `Source: ${source}`,
      ...(draft.dueAt ? [`Due: ${draft.dueAt}`] : []),
    ].join("\n\n");
    const ticket = await tx.ticket.create({
      data: {
        boardId: board.id,
        spaceId: scope.spaceId,
        number: await allocateTicketNumber(tx, board.id),
        title: input.title ?? draft.title,
        description,
        priority: input.priority ?? draft.priority,
        assigneeBotId: assignee?.id ?? null,
        createdByUserId: scope.userId,
      },
    });
    // The ticket, acceptance and runnable assignment must commit together. A retry
    // of an accepted suggestion cannot create another run, and the run reconciler
    // can recover the original run even if the post-commit nudge is lost.
    const run = assignee
      ? await queueTicketAssignment(
          tx,
          { spaceId: scope.spaceId, ticketId: ticket.id, botId: assignee.id },
          deps.deploymentLabs,
        )
      : null;
    if (assignee && !run)
      throw new ClientError("BAD_REQUEST", "The selected bot cannot start this task.");
    await tx.boardSuggestion.update({
      where: { id: row.id },
      data: { status: "accepted", ticketId: ticket.id },
    });
    return { ticket: toTicketDto(ticket, board.ticketPrefix), runId: run?.id ?? null };
  });
  if (result.runId) await wakeRun(deps.jobs, result.runId);
  await deps.onTicketChange?.({
    spaceId: scope.spaceId,
    boardId: board.id,
    ticketId: result.ticket?.id ?? "",
    assigneeBotId: result.ticket?.assigneeBotId ?? null,
    wakeAssignee: false,
  });
  return { ticket: result.ticket };
}
