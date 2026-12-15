import { useLingui } from "@lingui/react/macro";
import type { SpaceBot } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert } from "react-native";
import type { ApiRequestContext } from "../api/api";
import { captureApiRequestContext, rpc, selectedSpaceId } from "../api/api";
import type { MobileBot, MobileSpace } from "../api/mobile-types";
import { currentSessionGeneration } from "../api/session";
import { errorText } from "../api/user-error";
import { hapticSelection } from "../native/haptics";
import type { ReorderEntry } from "./bot-reorder";
import { applyBotReorder, canReorderSpace } from "./bot-reorder";
import type { InboxSpace } from "./inbox-spaces";

type PendingReorder = {
  spaceId: string;
  session: number;
  botIds: string[];
  expectedBotIds: string[];
  orderChanged: boolean;
  sectionUpdates: { botId: string; sectionId: string | null }[];
};

async function spaceRequestContext(
  spaceId: string,
  session: number,
): Promise<ApiRequestContext | null> {
  const context = await captureApiRequestContext();
  if (context.sessionGeneration !== session || currentSessionGeneration() !== session) {
    return null;
  }
  if (spaceId === selectedSpaceId()) return context;
  return { ...context, headers: { ...context.headers, "x-rakazo-space-id": spaceId } };
}

/**
 * Owns mobile inbox Reorder mode state, optimistic order overlays, and serialized session-bound
 * RPC persistence per space so rapid drags never race or overwrite base state.
 */
export function useBotReorder({
  currentSpaceId,
  baseBots,
  baseSpaces,
  displaySpaces,
  now,
  disabled,
  loadBots,
}: {
  currentSpaceId: string | undefined;
  baseBots: readonly MobileBot[];
  baseSpaces: readonly MobileSpace[];
  displaySpaces: readonly InboxSpace[];
  now: number;
  disabled: boolean;
  loadBots: () => Promise<unknown>;
}) {
  const { t } = useLingui();
  const [reordering, setReordering] = useState(false);
  const [optimisticBySpace, setOptimisticBySpace] = useState<
    ReadonlyMap<string, readonly (MobileBot | SpaceBot)[]>
  >(() => new Map());
  const optimisticRef = useRef(optimisticBySpace);
  optimisticRef.current = optimisticBySpace;
  const pendingRef = useRef(new Map<string, PendingReorder>());
  const flushingRef = useRef(new Set<string>());
  const revisionRef = useRef(new Map<string, number>());

  const clearOverlay = useCallback((spaceId: string) => {
    setOptimisticBySpace((current) => {
      if (!current.has(spaceId)) return current;
      const next = new Map(current);
      next.delete(spaceId);
      return next;
    });
  }, []);

  // Overlay any in-flight optimistic order onto the displayed spaces while keeping base state
  // untouched until the server snapshot catches up.
  const reorderSpaces = useMemo(() => {
    if (optimisticBySpace.size === 0) return displaySpaces;
    return displaySpaces.map((space) => {
      const overlay = optimisticBySpace.get(space.id);
      if (!overlay) return space;
      const visibleIds = new Set(space.bots.map((bot) => bot.id));
      const byId = new Map(space.bots.map((bot) => [bot.id, bot]));
      const ordered: (MobileBot | SpaceBot)[] = [];
      for (const item of overlay) {
        if (!visibleIds.has(item.id)) continue;
        const current = byId.get(item.id) ?? item;
        ordered.push(
          current.sectionId === item.sectionId
            ? current
            : { ...current, sectionId: item.sectionId },
        );
      }
      return { ...space, bots: ordered };
    });
  }, [displaySpaces, optimisticBySpace]);

  const canReorder = useMemo(
    () => !disabled && reorderSpaces.some((space) => canReorderSpace(space, now)),
    [disabled, now, reorderSpaces],
  );

  useEffect(() => {
    if (reordering && !canReorder) setReordering(false);
  }, [canReorder, reordering]);

  const enterReorder = useCallback(() => {
    hapticSelection();
    setReordering(true);
  }, []);

  const exitReorder = useCallback(() => {
    hapticSelection();
    setReordering(false);
  }, []);

  const flushSpace = useCallback(
    async (spaceId: string) => {
      if (flushingRef.current.has(spaceId)) return;
      flushingRef.current.add(spaceId);
      const startRevision = revisionRef.current.get(spaceId) ?? 0;
      let lastSession = currentSessionGeneration();
      let failed: unknown = null;
      let abortedBySession = false;

      try {
        while (pendingRef.current.has(spaceId)) {
          const next = pendingRef.current.get(spaceId)!;
          pendingRef.current.delete(spaceId);
          lastSession = next.session;

          const requestContext = await spaceRequestContext(spaceId, next.session);
          if (!requestContext) {
            abortedBySession = true;
            pendingRef.current.delete(spaceId);
            break;
          }

          for (const update of next.sectionUpdates) {
            if (currentSessionGeneration() !== next.session) {
              abortedBySession = true;
              break;
            }
            await rpc(
              "bots/update",
              { botId: update.botId, sectionId: update.sectionId },
              { requestContext, skipSpaceAuthRecovery: true },
            );
          }
          if (abortedBySession) {
            pendingRef.current.delete(spaceId);
            break;
          }

          if (next.orderChanged) {
            if (currentSessionGeneration() !== next.session) {
              abortedBySession = true;
              pendingRef.current.delete(spaceId);
              break;
            }
            await rpc(
              "bots/reorder",
              { botIds: next.botIds, expectedBotIds: next.expectedBotIds },
              { requestContext, skipSpaceAuthRecovery: true },
            );
          }
        }
      } catch (err) {
        failed = err;
        pendingRef.current.delete(spaceId);
      } finally {
        flushingRef.current.delete(spaceId);
      }

      if (abortedBySession || lastSession !== currentSessionGeneration()) return;

      if (failed) {
        clearOverlay(spaceId);
        await bestEffort("reload bots after reorder failure", loadBots());
        if (lastSession !== currentSessionGeneration()) return;
        Alert.alert(t`Could not reorder bots`, errorText(failed, t`Try again.`));
        return;
      }

      if (pendingRef.current.has(spaceId)) {
        void flushSpace(spaceId);
        return;
      }

      // Reconcile the base roster against the server snapshot before dropping the overlay.
      const savedRevision = revisionRef.current.get(spaceId) ?? startRevision;
      await bestEffort("reload bots after reorder", loadBots());
      if (
        lastSession === currentSessionGeneration() &&
        !pendingRef.current.has(spaceId) &&
        (revisionRef.current.get(spaceId) ?? 0) === savedRevision
      ) {
        clearOverlay(spaceId);
      }
    },
    [clearOverlay, loadBots, t],
  );

  const commitReorder = useCallback(
    (entries: readonly ReorderEntry[], fromIndex: number, toIndex: number) => {
      const moved = entries[fromIndex];
      if (moved?.kind !== "bot") return;
      const spaceId = moved.spaceId;
      const rawSpaceBots: readonly (MobileBot | SpaceBot)[] =
        optimisticRef.current.get(spaceId) ??
        (spaceId === currentSpaceId
          ? baseBots
          : (baseSpaces.find((space) => space.id === spaceId)?.bots ?? []));
      if (rawSpaceBots.length === 0) return;

      const result = applyBotReorder(entries, rawSpaceBots, fromIndex, toIndex);
      if (!result) return;
      const orderChanged = result.botIds.some((id, index) => id !== result.expectedBotIds[index]);
      if (!orderChanged && !result.sectionChanged) return;

      const session = currentSessionGeneration();
      revisionRef.current.set(spaceId, (revisionRef.current.get(spaceId) ?? 0) + 1);
      setOptimisticBySpace((current) => new Map(current).set(spaceId, result.bots));

      const existing = pendingRef.current.get(spaceId);
      const sameSession = existing?.session === session;
      const sectionUpdates = [...(sameSession ? (existing?.sectionUpdates ?? []) : [])];
      if (result.sectionChanged) {
        const filtered = sectionUpdates.filter((u) => u.botId !== result.movedBotId);
        filtered.push({ botId: result.movedBotId, sectionId: result.nextSectionId });
        sectionUpdates.length = 0;
        sectionUpdates.push(...filtered);
      }

      pendingRef.current.set(spaceId, {
        spaceId,
        session,
        botIds: result.botIds,
        expectedBotIds: sameSession
          ? (existing?.expectedBotIds ?? result.expectedBotIds)
          : result.expectedBotIds,
        orderChanged: (sameSession && (existing?.orderChanged ?? false)) || orderChanged,
        sectionUpdates,
      });
      void flushSpace(spaceId);
    },
    [baseBots, baseSpaces, currentSpaceId, flushSpace],
  );

  return { reordering, canReorder, reorderSpaces, enterReorder, exitReorder, commitReorder };
}
