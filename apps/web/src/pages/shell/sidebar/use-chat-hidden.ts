import { useLingui } from "@lingui/react/macro";
import type { Bot, Space } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import { toast } from "@rakazo/ui-web";
import type { Dispatch, SetStateAction } from "react";
import { useCallback, useRef } from "react";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import { rpcForSpace } from "../../../lib/query/rpc";

export type HideTarget = { id: string; spaceId: string };
export type SetChatHidden = (chat: HideTarget, hidden: boolean) => void;

/** Hides or shows a bot's chat in any listed space; the roster moves it at once. */
export function useChatHidden({
  rpc,
  openSpaceId,
  setBots,
  setSpaces,
  refreshBots,
}: {
  rpc: ReturnType<typeof createSpaceRpc>;
  openSpaceId: string | undefined;
  setBots: Dispatch<SetStateAction<Bot[]>>;
  setSpaces: Dispatch<SetStateAction<Space[]>>;
  refreshBots: () => Promise<void>;
}): SetChatHidden {
  const { t } = useLingui();
  // One request at a time per bot, so a quick hide/show keeps the server's order.
  const queues = useRef(new Map<string, Promise<void>>());
  return useCallback(
    (chat, hidden) => {
      const apply = (value: boolean, onlyIfCurrent: boolean) => {
        const set = <T extends { id: string; hidden?: boolean }>(chats: T[]) =>
          chats.map((item) => {
            if (item.id !== chat.id) return item;
            if (onlyIfCurrent) {
              // Undo this request only while the chat still shows what it sent.
              return item.hidden === value ? { ...item, hidden: !value } : item;
            }
            return { ...item, hidden: value };
          });
        if (chat.spaceId === openSpaceId) setBots(set);
        setSpaces((spaces) =>
          spaces.map((space) =>
            space.id === chat.spaceId ? { ...space, bots: set(space.bots) } : space,
          ),
        );
      };
      const client = chat.spaceId === openSpaceId ? rpc : rpcForSpace(chat.spaceId);
      apply(hidden, false);
      const queued = (queues.current.get(chat.id) ?? Promise.resolve()).then(async () => {
        try {
          await client.threads.hide({ botId: chat.id, hidden });
          await bestEffort("refresh the roster after hiding a chat", refreshBots());
        } catch {
          // A later toggle may have moved on; only undo the value this request set.
          apply(hidden, true);
          toast.error(t`Could not save`);
          await bestEffort("refresh the roster after a failed hide", refreshBots());
        }
      });
      queues.current.set(chat.id, queued);
      void queued.finally(() => {
        if (queues.current.get(chat.id) === queued) queues.current.delete(chat.id);
      });
    },
    [rpc, openSpaceId, setBots, setSpaces, refreshBots, t],
  );
}
