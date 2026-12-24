import { createHash } from "node:crypto";
import { conversationDelivery } from "@rakazo/adapters";
import type { Actor, SettingsScope } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { requireSpaceOwner, safeIsSpaceOwner } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { RouterDeps } from "../router.js";

type Deps = Pick<RouterDeps, "prisma" | "jobs" | "events" | "memoryProviders">;

/** Never offer a different Space's turns, even if both use the same account connection. */
async function batch(deps: Deps, actor: Actor, scope: SettingsScope) {
  const { spaceId, userId } = actor;
  const run = { spaceId, userId, bot: { userId } };
  if (!(await deps.prisma.refusedMemoryTurn.findFirst({ where: { run }, select: { id: true } })))
    return;
  const current = await deps.memoryProviders.resolve(spaceId);
  const retry = current?.retry;
  const connectionIdentity = current?.provider.connectionIdentity;
  if (!retry || !connectionIdentity || !current?.provider.retainConversation) return;
  if (scope === "account" ? retry.accountOwner !== userId : retry.accountOwner !== undefined)
    return;
  const storage = current.provider.conversationStorage ?? "turn";
  const turns = await deps.prisma.refusedMemoryTurn.findMany({
    where: {
      run,
      destination: retry.destination,
      storage,
      OR: [
        { scope: "isolated", run: { bot: { memoryScope: "isolated" } } },
        { scope: "shared", run: { bot: { memoryScope: "shared" } } },
        { scope: current.defaultScope, run: { bot: { memoryScope: null } } },
      ],
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 5,
    select: { id: true, runId: true, scope: true, generation: true, messageIds: true },
  });
  if (!turns.length) return;
  // A new rejection (even for the same run), different key, or changed selection needs new consent.
  const token = createHash("sha256")
    .update(
      JSON.stringify([spaceId, userId, scope, connectionIdentity, turns.map((turn) => turn.id)]),
    )
    .digest("hex");
  return { turns, token, connectionIdentity, storage };
}

export async function missedMemoryTurns(deps: Deps, actor: Actor, scope: SettingsScope) {
  if (!(await safeIsSpaceOwner(deps.prisma, actor))) return;
  // An unreadable key must not hide the settings needed to replace it.
  const ready = await bestEffort("read missed memory turns", batch(deps, actor, scope));
  if (ready) return { count: ready.turns.length, token: ready.token };
}

export async function resendMissedTurns(
  deps: Deps,
  actor: Actor,
  input: { scope: SettingsScope; token: string },
) {
  await requireSpaceOwner(deps.prisma, actor);
  const ready = await batch(deps, actor, input.scope);
  const changed = () =>
    new ClientError(
      "CONFLICT",
      "The connection or missed turns changed. Reopen Memory to review them.",
    );
  if (!ready || ready.token !== input.token) throw changed();
  const deliveries = ready.turns.map((turn) =>
    conversationDelivery(
      deps,
      actor.spaceId,
      {
        runId: turn.runId,
        messageIds: turn.messageIds,
        target: {
          connectionIdentity: ready.connectionIdentity,
          scope: turn.scope === "shared" ? "shared" : "isolated",
          storage: ready.storage,
          generation: turn.generation,
        },
      },
      turn.id,
    ),
  );
  await deps.prisma.$transaction(async (tx) => {
    const claimed = await tx.refusedMemoryTurn.deleteMany({
      where: {
        id: { in: ready.turns.map((turn) => turn.id) },
        run: { spaceId: actor.spaceId, userId: actor.userId },
      },
    });
    if (claimed.count !== ready.turns.length) throw changed();
    for (const delivery of deliveries) await delivery.enqueue(tx);
  });
  for (const delivery of deliveries) delivery.start();
  await bestEffort(
    "memory resend signal",
    deps.events.publishSpaceChange?.(actor.spaceId, "memory"),
  );
  return { ok: true as const };
}
