import { purgeClearedConversationMemory } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { RouterDeps } from "../router.js";
import { computerContext } from "../routes/shared.js";

export async function purgeClearedThreadMemory(
  deps: Pick<RouterDeps, "prisma" | "memoryProviders" | "jobs">,
  actor: Actor,
  target:
    | Parameters<typeof purgeClearedConversationMemory>[2]
    | { kind: "devTask"; threadId: string; botId: string },
  historyCompactionGeneration: number,
): Promise<void> {
  if (target.kind === "devTask") return;
  return purgeClearedConversationMemory(
    deps,
    computerContext(
      actor,
      target.kind === "group" ? (target.memberBotIds[0] ?? "") : target.botId,
      `thread-clear:${target.threadId}`,
    ),
    target,
    historyCompactionGeneration,
  );
}
