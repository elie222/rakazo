import { abortableDelay } from "@rakazo/core";
import { useCallback, useEffect, useRef } from "react";
import { parsePath } from "react-router-dom";
import {
  discardPrimedBootstrap,
  primeSpaceBootstrap,
  seedPrimedBootstrap,
} from "../../lib/bootstrap";
import { initialBootstrapTarget } from "../../lib/bootstrap-target";
import { getSnapshot as getCallSnapshot, isLeavingSession } from "../../lib/calls/call-session";
import { speaker } from "../../lib/calls/tts";
import { firstFrameThread } from "../../lib/chat/first-frame";
import { queryClient, spaceQueries, spaceSeedKey } from "../../lib/query/query";
import { selectedSpaceId, selectSpace } from "../../lib/query/rpc";
import { leaveOrganization } from "../../lib/spaces/organizations";
import { useEventListener } from "../../lib/use-event-listener";
import { readShellOverlay, searchString, withShellOverlay } from "./shell-overlay-url";
import type { SpaceRoster } from "./sidebar/use-space-roster";
import { remountShellForSpace, seedForSwitch, spaceSwitchDecision } from "./space-switch";
import type { useShellNavigation } from "./use-shell-navigation";

/**
 * Opens a chat in any of the user's spaces, including another organization's; another space loads
 * first, then the shell remounts into it.
 */
export function useOpenSpaceChat({
  bootstrapSpaceId,
  userId,
  navigate,
  navigationRevision,
  overlayRevision,
  closeMobileSidebar,
  roster: { beginSpaceSwitch, shownSpaces },
}: {
  bootstrapSpaceId: string | undefined;
  userId: string | undefined;
  navigate: ReturnType<typeof useShellNavigation>["navigate"];
  navigationRevision: ReturnType<typeof useShellNavigation>["navigationRevision"];
  overlayRevision: ReturnType<typeof useShellNavigation>["overlayRevision"];
  closeMobileSidebar: () => void;
  roster: Pick<SpaceRoster, "beginSpaceSwitch" | "shownSpaces">;
}) {
  const spaceSwitchRequest = useRef(0);
  useEventListener(window, "popstate", () => {
    spaceSwitchRequest.current += 1;
  });
  useEffect(
    () => () => {
      // A switch still loading when this shell goes away (another page, or a
      // newer switch) must not pull the user back to its space afterwards.
      spaceSwitchRequest.current += 1;
    },
    [],
  );
  return useCallback(
    (spaceId: string, path: string) => {
      closeMobileSidebar();
      const request = ++spaceSwitchRequest.current;
      const startedNavigation = ++navigationRevision.current;
      const startedOverlay = overlayRevision.current;
      const startedIndex = window.history.state?.idx;
      const previousEffective = selectedSpaceId() ?? bootstrapSpaceId;
      // Persist the active space (including primary) so voice/RPC headers match the chat.
      if (previousEffective === spaceId) {
        if (selectSpace(spaceId)) navigate(path);
        return;
      }
      // Signing out clears the selected space; a switch that finishes afterwards must not select one.
      const live = () => request === spaceSwitchRequest.current && !isLeavingSession();
      const startedAt = window.location.pathname;
      const decision = () =>
        spaceSwitchDecision(
          live() &&
            startedNavigation === navigationRevision.current &&
            startedIndex === window.history.state?.idx,
          startedAt,
          window.location.pathname,
          Boolean(getCallSnapshot()),
        );
      const current = () => decision() !== "abandon";
      const reload = async () => {
        await leaveOrganization(userId ?? null, previousEffective, spaceId);
        if (!current() || !selectSpace(spaceId)) return false;
        window.location.assign(destination());
        return true;
      };
      const destination = () => {
        if (overlayRevision.current === startedOverlay) return path;
        const { pathname, search, hash } = parsePath(path);
        const overlay = readShellOverlay(new URLSearchParams(window.location.search));
        const params = withShellOverlay(new URLSearchParams(search), overlay);
        return `${pathname ?? ""}${searchString(params)}${hash ?? ""}`;
      };
      // Another space is an auth boundary: its bootstrap is loaded first, under that
      // space's header, then the shell remounts so none of this space's state survives.
      // A call in progress, or a page outside the shell, still reloads.
      const target = initialBootstrapTarget(path, false);
      if (!target || getCallSnapshot()) {
        void reload();
        return;
      }
      // A space visited before opens at once with its saved chat, refreshing behind it.
      const saved = queryClient.getQueryData(spaceSeedKey(userId ?? null, spaceId));
      const cached = saved && seedForSwitch(saved, shownSpaces(), target);
      const primed = primeSpaceBootstrap(spaceId, target.botId, cached);
      const commit = () => {
        const action = decision();
        if (action !== "commit") return action;
        if (!selectSpace(spaceId)) return "abandon";
        void leaveOrganization(userId ?? null, previousEffective, spaceId);
        // Playback belongs to the conversation being left.
        speaker.stop();
        // Resolving a link in its own space must not leave a second copy for Back.
        const next = destination();
        const { pathname, search, hash } = window.location;
        if (next === pathname + search + hash) navigate(next, { replace: true });
        else navigate(next);
        return "commit";
      };
      /** What `commit` decided once the shell could remount; a commit that threw abandoned. */
      const remount = (complete: boolean) => {
        let decided!: (action: ReturnType<typeof commit>) => void;
        const outcome = new Promise<ReturnType<typeof commit>>((resolve) => {
          decided = resolve;
        });
        remountShellForSpace(() => {
          let action: ReturnType<typeof commit> = "abandon";
          try {
            action = commit();
            return action === "commit";
          } finally {
            decided(action);
          }
        }, complete);
        return outcome;
      };
      /** Whether the app left for the other space, by remounting the shell or reloading the page. */
      const leave = async () => {
        let seed = cached;
        if (!seed) {
          const loaded = await primed.then(
            (value) => value,
            () => null,
          );
          // A call started while the bootstrap loaded belongs to this space.
          if (!current() || !loaded || getCallSnapshot()) {
            discardPrimedBootstrap(primed);
            return current() && reload();
          }
          seed = loaded;
        }
        // A link to a message loads the part of the chat around it first.
        const jumps = new URLSearchParams(parsePath(path).search).has("m");
        const bot = target.botId && !jumps && seed.bots.find(({ id }) => id === target.botId);
        const complete = Boolean(
          bot && firstFrameThread(spaceQueries(userId ?? null, spaceId), seed, bot),
        );
        if (complete && !cached) seedPrimedBootstrap(primed, seed);
        const action = await remount(complete);
        if (action === "commit") return true;
        discardPrimedBootstrap(primed);
        if (action !== "reload") return false;
        // Leave the view-transition update before starting a full navigation.
        await abortableDelay(0);
        return current() && reload();
      };
      const endSwitch = beginSpaceSwitch(current);
      void (async () => {
        let leftSpace = false;
        try {
          leftSpace = await leave();
        } finally {
          endSwitch(leftSpace);
        }
      })();
    },
    [
      beginSpaceSwitch,
      shownSpaces,
      bootstrapSpaceId,
      navigate,
      navigationRevision,
      overlayRevision,
      userId,
    ],
  );
}
