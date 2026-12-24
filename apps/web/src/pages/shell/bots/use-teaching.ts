import { fetchFresh } from "@rakazo/core/query";
import type { RefObject } from "react";
import { useCallback, useState } from "react";
import { settleTeachComputerInput } from "../../../components/teach/teach-computer-input-chain";
import type { spaceQueries } from "../../../lib/query/query";
import { queryClient } from "../../../lib/query/query";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import type { useThreadState } from "../chat/use-thread-state";

/**
 * Stopping a skill being taught on the computer, and reading its state back once the computer
 * recovers. Both act on the bot open now, read through `activeBotId`.
 */
export function useTeaching({
  rpc,
  queries,
  thread,
  activeId,
  activeBotId,
  refreshThreadRef,
  closeComputer,
}: {
  rpc: ReturnType<typeof createSpaceRpc>;
  queries: ReturnType<typeof spaceQueries>;
  thread: ReturnType<typeof useThreadState>;
  activeId: string | undefined;
  activeBotId: RefObject<string | undefined>;
  refreshThreadRef: RefObject<(botId: string) => Promise<unknown>>;
  closeComputer: () => void;
}) {
  const [stopping, setStopping] = useState<string[]>([]);
  const teachBusy = activeId !== undefined && stopping.includes(activeId);
  const stopTeaching = useCallback(async () => {
    const id = activeBotId.current;
    if (!id || teachBusy) return;
    const recording = thread.taughtSkills.find(
      (skill) => skill.status === "recording" && thread.taughtSkillsBotId === id,
    );
    if (!recording) return;
    setStopping((ids) => [...ids, id]);
    try {
      await settleTeachComputerInput(id);
      await rpc.skills.stop({ skillId: recording.id });
      if (activeBotId.current !== id) return;
      await refreshThreadRef.current(id);
      if (activeBotId.current === id) closeComputer();
    } finally {
      setStopping((ids) => ids.filter((pending) => pending !== id));
    }
  }, [teachBusy, thread.taughtSkills, thread.taughtSkillsBotId]);
  // Teach chrome needs skills applied before this resolves — refreshThread only
  // kicks skills.list off in the background, so Stop teaching would never mount
  // if that background call failed or lagged behind local recovery.
  const refreshActiveTeaching = useCallback(async () => {
    const id = activeBotId.current;
    if (!id) return;
    await refreshThreadRef.current(id);
    const skills = await fetchFresh(
      queryClient,
      queries.skills.list.queryOptions({ input: { botId: id } }),
    );
    if (activeBotId.current !== id) return;
    thread.setTaughtSkills(skills);
    thread.setTaughtSkillsBotId(id);
  }, []);
  return { teachBusy, stopTeaching, refreshActiveTeaching };
}

/** The skill being taught to `botId` now, if any. */
export function recordingSkillFor(
  botId: string | undefined,
  thread: ReturnType<typeof useThreadState>,
  queries: ReturnType<typeof spaceQueries>,
) {
  if (!botId) return null;
  // Until this visit's read lands, a bot shows the skills it had last time.
  const skills =
    thread.taughtSkillsBotId === botId
      ? thread.taughtSkills
      : (queryClient.getQueryData(queries.skills.list.queryKey({ input: { botId } })) ?? []);
  return skills.find((skill) => skill.status === "recording") ?? null;
}
