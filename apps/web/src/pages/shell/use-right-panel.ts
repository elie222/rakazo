import type { Routine } from "@rakazo/contracts";
import type { Dispatch, SetStateAction } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { SetURLSearchParams } from "react-router-dom";
import type { Panel, RightPanelState } from "./right-panel-state";
import {
  panelClosesOnEscape,
  readRightPanelState,
  rightPanelStorageKey,
  writeRightPanelState,
} from "./right-panel-state";

/** Unfolds a bot's Settings. A number, as the model link sends, also focuses the model. */
export type SettingsRequest = number | { focusModel: false };

/** The panel beside the chat. Each chat remembers its own; see `useRightPanelRestore`. */
export function useRightPanel({
  searchParams,
  setSearchParams,
}: {
  searchParams: URLSearchParams;
  setSearchParams: SetURLSearchParams;
}) {
  const [modelFocusRequest, setModelFocusRequest] = useState<SettingsRequest>(0);
  const [panel, setPanelState] = useState<Panel>(null);
  const [panelCoversChat, setPanelCoversChat] = useState(false);
  const [panelOverlays, setPanelOverlays] = useState(false);
  const [restoredPanelKey, setRestoredPanelKey] = useState<string | null>(null);
  const panelStorageKeyRef = useRef<string | null>(null);
  const observedPanelKey = useRef<string | null>(null);
  const explicitPanelTarget = useRef<string | null>(null);
  const pendingPanelRestore = useRef<RightPanelState | null>(null);
  const pendingExplicitPanel = useRef(false);
  const panelSearch = useRef({ searchParams, setSearchParams });
  panelSearch.current = { searchParams, setSearchParams };
  const setPanel = useCallback((next: Panel | ((current: Panel) => Panel)) => {
    // A user navigation wins over a saved routine still waiting for its list.
    pendingPanelRestore.current = null;
    pendingExplicitPanel.current = panelStorageKeyRef.current === null;
    setRestoredPanelKey(panelStorageKeyRef.current);
    setModelFocusRequest(0);
    setPanelState(next);
    const currentSearch = panelSearch.current;
    if (currentSearch.searchParams.has("routine")) {
      const params = new URLSearchParams(currentSearch.searchParams);
      params.delete("routine");
      currentSearch.setSearchParams(params, { replace: true });
    }
  }, []);

  /** Opens `next` in another chat, saved under that chat's `destKey` rather than this one's. */
  function openPanelInChat(destKey: string | null, next: Panel, navigateToChat: () => void) {
    explicitPanelTarget.current = destKey;
    pendingPanelRestore.current = null;
    navigateToChat();
    // Mark the destination key restored so we do not write settings onto the source chat.
    setPanelState(next);
    setRestoredPanelKey(destKey);
  }

  const dismissPanel = useCallback(
    (computerOpen: boolean, hasHelper: boolean) => {
      if ((panel === "helper" && !hasHelper) || !panelClosesOnEscape(panel, computerOpen))
        return false;
      setPanel(null);
      return true;
    },
    [panel, setPanel],
  );

  return {
    panel,
    setPanel,
    setPanelState,
    panelCoversChat,
    setPanelCoversChat,
    panelOverlays,
    setPanelOverlays,
    dismissPanel,
    openPanelInChat,
    modelFocusRequest,
    setModelFocusRequest,
    restoredPanelKey,
    setRestoredPanelKey,
    panelStorageKeyRef,
    observedPanelKey,
    explicitPanelTarget,
    pendingPanelRestore,
    pendingExplicitPanel,
  };
}

export type RightPanel = ReturnType<typeof useRightPanel>;

/** Restores the open chat's saved panel and saves changes to it. */
export function useRightPanelRestore({
  rightPanel,
  userId,
  spaceId,
  inGroup,
  panelTarget,
  activeId,
  routines,
  routinesBotId,
  searchParams,
  editingRoutineId,
  restoreRoutine,
  leaveRoutine,
}: {
  rightPanel: RightPanel;
  userId: string | undefined;
  spaceId: string | undefined;
  inGroup: boolean;
  panelTarget: string | undefined;
  activeId: string | undefined;
  routines: Routine[];
  routinesBotId: string | null;
  searchParams: URLSearchParams;
  editingRoutineId: string | undefined;
  restoreRoutine: (routine: Routine | null) => void;
  leaveRoutine: () => void;
}) {
  const {
    panel,
    setPanelState,
    restoredPanelKey,
    setRestoredPanelKey,
    panelStorageKeyRef,
    observedPanelKey,
    explicitPanelTarget,
    pendingPanelRestore,
    pendingExplicitPanel,
  } = rightPanel;
  const panelStorageKey =
    userId && spaceId && panelTarget
      ? rightPanelStorageKey(userId, spaceId, inGroup ? "group" : "bot", panelTarget)
      : null;
  panelStorageKeyRef.current = panelStorageKey;

  useEffect(() => {
    if (panel !== "routine") {
      leaveRoutine();
    }
  }, [panel]);

  useEffect(() => {
    if (!panelStorageKey) return;
    if (observedPanelKey.current !== panelStorageKey || pendingExplicitPanel.current) {
      observedPanelKey.current = panelStorageKey;
      if (pendingExplicitPanel.current || explicitPanelTarget.current === panelStorageKey) {
        pendingExplicitPanel.current = false;
        explicitPanelTarget.current = null;
        pendingPanelRestore.current = null;
        setRestoredPanelKey(panelStorageKey);
        return;
      }
      explicitPanelTarget.current = null;
      // Each chat opens with its own saved panel, closed unless the user left it open there.
      pendingPanelRestore.current = readRightPanelState(panelStorageKey);
    }
    const saved = pendingPanelRestore.current;
    if (!saved) return;
    // Explicit routine links take precedence over a local layout preference.
    if (searchParams.has("routine")) {
      pendingPanelRestore.current = null;
      return;
    }
    if (saved.panel === "routine" && saved.routineId && routinesBotId !== activeId) {
      setPanelState(null);
      return;
    }
    let next = saved.panel;
    if (next === "routine") {
      const routine = saved.routineId
        ? routines.find((item) => item.id === saved.routineId)
        : undefined;
      if (saved.routineId && !routine) next = "routines";
      restoreRoutine(routine ?? null);
    }
    pendingPanelRestore.current = null;
    setPanelState(next);
    setRestoredPanelKey(panelStorageKey);
  }, [panelStorageKey, activeId, routinesBotId, routines, searchParams]);

  useEffect(() => {
    // Do not gate writes on ?routine= staying in the URL — a stuck/failed routine
    // list would freeze layout prefs. Deep-link handling uses setPanelState for the
    // bot-switch close so restoredPanelKey stays unset until an intentional setPanel.
    if (!panelStorageKey || restoredPanelKey !== panelStorageKey || pendingPanelRestore.current)
      return;
    writeRightPanelState(panelStorageKey, panel, editingRoutineId);
  }, [panelStorageKey, restoredPanelKey, panel, editingRoutineId]);
}

export function botPanelNeedsRoutines(
  panel: Panel,
  searchParams: URLSearchParams,
  userId: string | undefined,
  spaceId: string | null | undefined,
  botId: string | undefined,
): boolean {
  if (panel === "settings" || panel === "routines" || panel === "routine") return true;
  if (searchParams.has("routine")) return true;
  if (!userId || !spaceId || !botId) return false;
  const saved = readRightPanelState(rightPanelStorageKey(userId, spaceId, "bot", botId));
  return saved.panel === "settings" || saved.panel === "routines" || saved.panel === "routine";
}

export function chatSettingsOpener(
  rightPanel: RightPanel,
  userId: string | undefined,
  currentSpaceId: string | undefined,
  openSpaceChat: (spaceId: string, path: string) => void,
  navigate: (path: string) => void,
) {
  return function openChatSettings(
    kind: "bot" | "group",
    id: string,
    spaceId = currentSpaceId,
    unfold = false,
  ) {
    const destKey = userId && spaceId ? rightPanelStorageKey(userId, spaceId, kind, id) : null;
    const nextPanel = kind === "bot" ? "settings" : "group-settings";
    const path = kind === "bot" ? `/app/${id}` : `/app/g/${id}`;
    if (spaceId && spaceId !== currentSpaceId) {
      if (destKey) writeRightPanelState(destKey, nextPanel);
      openSpaceChat(spaceId, path);
      return;
    }
    rightPanel.openPanelInChat(destKey, nextPanel, () => navigate(path));
    if (unfold) rightPanel.setModelFocusRequest({ focusModel: false });
  };
}

/** Stable callbacks passed to memoized composer and side-panel subtrees. */
export function useShellPanelCallbacks<
  TBot extends { id: string },
  TMe extends { sandboxProvider?: string | null; computerSettingsEnabled?: boolean | null },
>(
  roster: {
    setBots: Dispatch<SetStateAction<TBot[]>>;
    bootstrapMe: TMe | null | undefined;
    setBootstrapMe: Dispatch<SetStateAction<TMe | null | undefined>>;
  },
  rightPanel: { dismissPanel: (computerOpen: boolean, hasHelper: boolean) => boolean },
  dialogs: { setClearTarget: (target: { kind: "bot"; chat: TBot }) => void },
  openSettings: (
    section: "models" | "computer",
    spaceId?: string | null,
    provider?: string | null,
  ) => void,
  computerOpen: boolean,
  hasHelper: boolean,
  holdComputerRecovery: () => void,
) {
  const { setBots, bootstrapMe, setBootstrapMe } = roster;
  const { dismissPanel } = rightPanel;
  const { setClearTarget } = dialogs;
  const computerSettingsEnabled = bootstrapMe?.computerSettingsEnabled === true;
  const onBotSaved = useCallback(
    (u: TBot) => setBots((c) => c.map((b) => (b.id === u.id ? u : b))),
    [setBots],
  );
  const onDismissPanel = useCallback(
    () => dismissPanel(computerOpen, hasHelper),
    [dismissPanel, computerOpen, hasHelper],
  );
  const onConnectModelProvider = useCallback(
    (p: string) => openSettings("models", null, p),
    [openSettings],
  );
  const onClearBot = useCallback(
    (chat: TBot) => setClearTarget({ kind: "bot", chat }),
    [setClearTarget],
  );
  const onComputerRecovered = useCallback(
    (sandboxProvider: string) => {
      setBootstrapMe((prev) => (prev ? { ...prev, sandboxProvider } : prev));
      holdComputerRecovery();
    },
    [setBootstrapMe, holdComputerRecovery],
  );
  const openComputerSettings = useCallback(() => openSettings("computer"), [openSettings]);
  return {
    onBotSaved,
    onDismissPanel,
    onConnectModelProvider,
    onClearBot,
    onComputerRecovered,
    onOpenComputerSettings: computerSettingsEnabled ? openComputerSettings : undefined,
  };
}
