import { useLingui } from "@lingui/react/macro";
import type { Bot, Space } from "@rakazo/contracts";
import { toast } from "@rakazo/ui-web";
import type { Dispatch, SetStateAction } from "react";
import { useCallback } from "react";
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
  return useCallback(
    (chat, hidden) => {
      const apply = (value: boolean) => {
        const set = <T extends { id: string; hidden?: boolean }>(chats: T[]) =>
          chats.map((item) => (item.id === chat.id ? { ...item, hidden: value } : item));
        if (chat.spaceId === openSpaceId) setBots(set);
        setSpaces((spaces) =>
          spaces.map((space) =>
            space.id === chat.spaceId ? { ...space, bots: set(space.bots) } : space,
          ),
        );
      };
      const client = chat.spaceId === openSpaceId ? rpc : rpcForSpace(chat.spaceId);
      apply(hidden);
      client.threads.hide({ botId: chat.id, hidden }).then(
        () => void refreshBots().catch(() => undefined),
        () => {
          apply(!hidden);
          toast.error(t`Could not save`);
        },
      );
    },
    [rpc, openSpaceId, setBots, setSpaces, refreshBots, t],
  );
}
