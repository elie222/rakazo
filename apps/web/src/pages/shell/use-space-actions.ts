import type { RefObject } from "react";
import type { RpcClient } from "../../lib/query/rpc";
import { rpcForSpace, selectedSpaceId, selectSpace } from "../../lib/query/rpc";
import { commitSpaceRename } from "./sidebar/space-sidebar";
import type { useSpaceRoster } from "./sidebar/use-space-roster";

type Roster = ReturnType<typeof useSpaceRoster>;

/** Renaming, removing, and leaving a space; leaving the open one reloads like a space switch. */
export function useSpaceActions({
  alive,
  setSpaces,
  refreshBots,
  bootstrapMe,
  closePanel,
}: {
  alive: RefObject<boolean>;
  setSpaces: Roster["setSpaces"];
  refreshBots: Roster["refreshBots"];
  bootstrapMe: Roster["bootstrapMe"];
  closePanel: () => void;
}) {
  async function renameSpace(spaceId: string, name: string, client: RpcClient) {
    await commitSpaceRename({
      rename: async () => {
        await client.spaces.rename({ spaceId, name });
      },
      apply: () => {
        setSpaces((current) =>
          current.map((space) => (space.id === spaceId ? { ...space, name } : space)),
        );
      },
      refresh: () => refreshBots(),
    });
  }

  async function removeSpace(spaceId: string) {
    const result = await rpcForSpace(spaceId).spaces.remove({ spaceId });
    if (!alive.current) return;
    closePanel();
    const effectiveSpaceId = selectedSpaceId() ?? bootstrapMe?.spaceId;
    if (effectiveSpaceId === spaceId) {
      // The auth boundary changed, so reload like a space switch.
      if (selectSpace(result.activeSpaceId)) {
        window.location.assign("/app");
        return;
      }
    }
    await refreshBots(true);
  }

  async function leftSpace(spaceId: string, activeSpaceId: string) {
    const effectiveSpaceId = selectedSpaceId() ?? bootstrapMe?.spaceId;
    // Leaving the open space changes the auth boundary, so reload like a space switch.
    if (effectiveSpaceId === spaceId && selectSpace(activeSpaceId)) {
      window.location.assign("/app");
      return;
    }
    await refreshBots(true);
  }

  /** Pauses or resumes a Space the member owns, then writes the state into its roster entry. */
  async function setSpacePaused(spaceId: string, paused: boolean, client: RpcClient) {
    const state = paused
      ? await client.spaces.pause({ spaceId })
      : await client.spaces.resume({ spaceId });
    if (!alive.current) return;
    setSpaces((current) =>
      current.map((space) =>
        space.id === spaceId
          ? { ...space, paused: state.status === "paused", pausedAt: state.pausedAt }
          : space,
      ),
    );
  }

  return {
    renameSpace,
    removeSpace,
    leftSpace,
    pauseSpace: (spaceId: string, client: RpcClient) => setSpacePaused(spaceId, true, client),
    resumeSpace: (spaceId: string, client: RpcClient) => setSpacePaused(spaceId, false, client),
  };
}
