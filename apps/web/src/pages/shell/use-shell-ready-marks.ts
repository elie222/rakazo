import { useLayoutEffect } from "react";
import { markAfterPaint, markOnce } from "../../lib/platform/performance";
import { markShellReady } from "./space-switch";

/** Marks the shell's first bots, thread and ready paint, and ends a space switch once it is ready. */
export function useShellReadyMarks({
  botsLoaded,
  active,
  snapshotBotId,
  ready,
}: {
  botsLoaded: boolean;
  active: { id: string } | undefined;
  /** The bot whose thread was read last. */
  snapshotBotId: string | undefined;
  ready: boolean;
}) {
  useLayoutEffect(() => {
    if (botsLoaded) {
      markOnce("rk:renderer:bots-committed");
      markAfterPaint("rk:renderer:bots-painted");
    }
    if (active && snapshotBotId === active.id) {
      markOnce("rk:renderer:thread-committed");
      markAfterPaint("rk:renderer:thread-painted");
    }
    if (ready) {
      markShellReady();
      markOnce("rk:renderer:shell-ready");
      markAfterPaint("rk:renderer:shell-painted");
    }
  }, [active, botsLoaded, ready, snapshotBotId]);
}

/**
 * Whether the shell shows the new-bot prompt and counts as ready, with the ready marks above.
 * Not while the shell is leaving: a roster with nothing anywhere is on its way to onboarding,
 * and a reopened group chat is on its way to that group.
 */
export function useShellReadiness(input: {
  roster: {
    initialBotsLoaded: boolean;
    bots: readonly unknown[];
    groups: readonly unknown[];
    archivedBots: readonly unknown[];
    archivedGroups: readonly unknown[];
    spaces: readonly { hasContent?: boolean }[];
    firstBotDue: boolean;
  };
  inGroup: boolean;
  active: { id: string } | undefined;
  activeGroup: unknown;
  routeGroupId: string | undefined;
  activeSnapshot: unknown;
  snapshotBotId: string | undefined;
}) {
  const { roster, inGroup, active, activeGroup, activeSnapshot } = input;
  const { initialBotsLoaded, bots } = roster;
  const showNewBotPrompt =
    initialBotsLoaded &&
    bots.length === 0 &&
    !activeGroup &&
    !input.routeGroupId &&
    (roster.groups.length > 0 ||
      roster.archivedBots.length > 0 ||
      roster.archivedGroups.length > 0 ||
      roster.spaces.some((space) => space.hasContent) ||
      // Someone who has chatted before, in a new organization: nothing is on its way to them.
      !roster.firstBotDue);
  const shellReady =
    initialBotsLoaded &&
    (inGroup
      ? Boolean(activeGroup && activeSnapshot)
      : bots.length === 0 || Boolean(active && activeSnapshot));
  useShellReadyMarks({
    botsLoaded: initialBotsLoaded,
    active,
    snapshotBotId: input.snapshotBotId,
    ready: shellReady,
  });
  return { showNewBotPrompt, shellReady };
}
