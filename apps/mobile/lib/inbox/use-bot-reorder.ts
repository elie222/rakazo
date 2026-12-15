import { useLingui } from "@lingui/react/macro";
import type { SpaceBot } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Dispatch, SetStateAction } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert } from "react-native";
import type { MobileBot, MobileSpace } from "../api/mobile-types";
import { currentSessionGeneration } from "../api/session";
import { errorText } from "../api/user-error";
import { hapticSelection } from "../native/haptics";
import type { BotReorderResult } from "./bot-reorder";
import { canReorderSpace } from "./bot-reorder";
import { chatRpc } from "./chat-rpc";
import type { InboxSpace } from "./inbox-spaces";

type PendingReorder = {
  spaceId: string;
  botIds: string[];
  expectedBotIds: string[];
  orderChanged: boolean;
  sectionUpdates: { botId: string; sectionId: string | null }[];
};

/**
 * Owns mobile inbox Reorder mode state, optimistic updates, and serialized RPC persistence per
 * space so rapid drags stay ordered and never race.
 */
export function useBotReorder({
  currentSpaceId,
  spaces,
  now,
  disabled,
  setBots,
  setSpaces,
  loadBots,
}: {
  currentSpaceId: string | undefined;
  spaces: readonly InboxSpace[];
  now: number;
  disabled: boolean;
  setBots: Dispatch<SetStateAction<MobileBot[]>>;
  setSpaces: Dispatch<SetStateAction<MobileSpace[]>>;
  loadBots: () => Promise<unknown>;
}) {
  const { t } = useLingui();
  const [reordering, setReordering] = useState(false);
  const pendingRef = useRef(new Map<string, PendingReorder>());
  const flushingRef = useRef(new Set<string>());

  const canReorder = useMemo(
    () => !disabled && spaces.some((space) => canReorderSpace(space, now)),
    [disabled, now, spaces],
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
      const session = currentSessionGeneration();
      let failed: unknown = null;
      try {
        while (pendingRef.current.has(spaceId)) {
          const next = pendingRef.current.get(spaceId)!;
          pendingRef.current.delete(spaceId);
          for (const update of next.sectionUpdates) {
            await chatRpc(spaceId, "bots/update", {
              botId: update.botId,
              sectionId: update.sectionId,
            });
          }
          if (next.orderChanged) {
            await chatRpc(spaceId, "bots/reorder", {
              botIds: next.botIds,
              expectedBotIds: next.expectedBotIds,
            });
          }
        }
      } catch (err) {
        failed = err;
        pendingRef.current.delete(spaceId);
      } finally {
        flushingRef.current.delete(spaceId);
      }

      if (failed) {
        if (session !== currentSessionGeneration()) return;
        await bestEffort("reload bots after reorder failure", loadBots());
        Alert.alert(t`Could not reorder bots`, errorText(failed, t`Try again.`));
        return;
      }

      // A new drag may have queued while we were finishing.
      if (pendingRef.current.has(spaceId)) {
        void flushSpace(spaceId);
      }
    },
    [loadBots, t],
  );

  const commitReorder = useCallback(
    (spaceId: string, result: BotReorderResult<MobileBot | SpaceBot>) => {
      const orderChanged = result.botIds.some((id, index) => id !== result.expectedBotIds[index]);
      if (!orderChanged && !result.sectionChanged) return;

      if (spaceId === currentSpaceId) {
        setBots(result.bots as MobileBot[]);
      }
      setSpaces((current) =>
        current.map((space) =>
          space.id === spaceId ? { ...space, bots: result.bots as SpaceBot[] } : space,
        ),
      );

      const existing = pendingRef.current.get(spaceId);
      const sectionUpdates = [...(existing?.sectionUpdates ?? [])];
      if (result.sectionChanged) {
        const filtered = sectionUpdates.filter((u) => u.botId !== result.movedBotId);
        filtered.push({ botId: result.movedBotId, sectionId: result.nextSectionId });
        sectionUpdates.length = 0;
        sectionUpdates.push(...filtered);
      }

      pendingRef.current.set(spaceId, {
        spaceId,
        botIds: result.botIds,
        expectedBotIds: existing?.expectedBotIds ?? result.expectedBotIds,
        orderChanged: (existing?.orderChanged ?? false) || orderChanged,
        sectionUpdates,
      });
      void flushSpace(spaceId);
    },
    [currentSpaceId, flushSpace, setBots, setSpaces],
  );

  return { reordering, canReorder, enterReorder, exitReorder, commitReorder };
}
