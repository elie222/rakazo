import { Trans, useLingui } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { Bot, ComputerReleaseReason, Me, Run, ThreadSnapshot } from "@rakazo/contracts";
import { COMPUTER_BUSY_ERROR, isComputerAllowanceUsed } from "@rakazo/contracts";
import {
  COMPUTER_CONTROL_HEARTBEAT_MS,
  COMPUTER_HEARTBEAT_MS,
  errorCode,
  isRetryableError,
  newClientId,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { Button, Spinner } from "@rakazo/ui-web";
import type { RefObject } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ComputerMaintenanceActions } from "../../../components/computers/ComputerMaintenanceActions";
import { ComputerRestartButton } from "../../../components/computers/ComputerRestartButton";
import { computersAreUnavailable } from "../../../components/computers/ComputersUnavailableHint";
import { runsOnUserMachine } from "../../../lib/computers/computer-sandbox";
import { bootComputerOnce, embeddableScreenUrl } from "../../../lib/computers/computer-screen";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import {
  computerBusyWithRun,
  screenMissing,
  userHoldsComputerControl,
} from "../../../lib/query/thread-events";
import { errorText } from "../../../lib/query/user-error";
import { useEventListener } from "../../../lib/use-event-listener";
import type { Panel } from "../right-panel-state";
import { hasOpenDismissOverlay, isComposingKey } from "../shell-shortcuts";
import type { ComputerState } from "./use-computer";

/** Booting, opening, taking over and releasing the computer, and what its views show. */
export function useComputerControls({
  rpc,
  state,
  panel,
  active,
  bots,
  botsRef,
  activeBotId,
  activeGroupId,
  runStatus,
  sandboxProvider,
  refreshThread,
  refreshGroupThread,
  onUpgrade,
  onSendError,
}: {
  rpc: ReturnType<typeof createSpaceRpc>;
  state: ComputerState;
  panel: Panel;
  active: Bot | undefined;
  bots: Bot[];
  botsRef: RefObject<Bot[]>;
  activeBotId: RefObject<string | undefined>;
  activeGroupId: RefObject<string | undefined>;
  runStatus: Run["status"] | undefined;
  sandboxProvider: Me["sandboxProvider"] | undefined;
  refreshThread: (
    botId: string,
    signal?: AbortSignal,
    options?: { readScreen?: boolean },
  ) => Promise<ThreadSnapshot>;
  refreshGroupThread: (groupId: string) => Promise<ThreadSnapshot>;
  onUpgrade: () => void;
  onSendError: (message: string) => void;
}) {
  const { t } = useLingui();
  const {
    computer,
    commitComputer,
    computerCacheRef,
    cacheComputerFor,
    setBootingBotId,
    booting,
    bootsInFlight,
    screenUrl,
    setScreenUrl,
    screenUrlLoadedBotId,
    setScreenUrlLoadedBotId,
    computerOpen,
    setComputerOpen,
    computerBotId,
    setComputerBotId,
    computerOpenRef,
    computerBotIdRef,
    computerRef,
    inputLease,
    computerError,
    setComputerError,
    computerErrorFromScreen,
    setComputerErrorFromScreen,
    screenLoadError,
    setScreenLoadError,
    screenAwaitsRetry,
    resetScreenReconnect,
    restartComputerScreen,
    computerVisible,
    refreshComputerScreen,
    refreshOwnControlScreen,
    ownControlLease,
    expectOwnAnswer,
    expectOwnControlEvent,
    forgetOwnControlEvent,
  } = state;
  // A new object holds the hint for another four seconds; null lets it go.
  const [recoveryHold, setRecoveryHold] = useState<object | null>(null);
  const showComputerRecoveryHint =
    computersAreUnavailable(sandboxProvider) || recoveryHold !== null;
  const releaseComputerRecovery = useCallback(() => setRecoveryHold(null), []);
  const holdComputerRecovery = useCallback(() => setRecoveryHold({}), []);
  useTimeout(releaseComputerRecovery, recoveryHold ? 4000 : null, recoveryHold);
  useEffect(() => {
    // The recovery hint shows in the bot panel; leaving it lets the hint go.
    if (panel !== "settings") releaseComputerRecovery();
  }, [panel, releaseComputerRecovery]);
  const computerBot =
    (computerBotId ? bots.find((bot) => bot.id === computerBotId) : undefined) ?? active;
  useEffect(() => {
    setScreenLoadError(null);
  }, [computerBot?.id, screenUrl]);
  const computerBoot = useRef<{ botId: string } | null>(null);
  const [refusedBootBotId, setRefusedBootBotId] = useState<string | null>(null);
  const controlRequests = useRef(new Set<string>());
  // A restart owns the next screen read; skip the panel read its cleared URL would start once.
  const skippedPanelScreenRead = useRef<string | null>(null);

  async function bootComputer({
    botId: targetBotId,
    takeControl: wantsControl,
    force = false,
  }: {
    botId: string;
    takeControl: boolean;
    force?: boolean;
  }) {
    if (wantsControl && controlRequests.current.has(targetBotId)) return;
    if (wantsControl) controlRequests.current.add(targetBotId);
    setScreenUrlLoadedBotId(null);
    screenAwaitsRetry.current = false;
    const boot = { botId: targetBotId };
    computerBoot.current = boot;
    const stillThisBoot = () => computerBoot.current === boot;
    const stillThisBot = () =>
      computerBotIdRef.current === targetBotId || activeBotId.current === targetBotId;
    const cached = computerCacheRef.current.get(targetBotId);
    const targetComputer = computer?.botId === targetBotId ? computer : (cached?.computer ?? null);
    const targetScreen = computer?.botId === targetBotId ? screenUrl : (cached?.screenUrl ?? null);
    const needsBoot = force || targetComputer?.state !== "running" || !targetScreen;
    if (needsBoot) setBootingBotId(targetBotId);
    setComputerError(null);
    setComputerErrorFromScreen(false);
    setRefusedBootBotId(null);
    let starting = needsBoot;
    let known = targetComputer;
    // Someone who may not drive this computer still opens it to watch.
    let takeControl = wantsControl && known?.canControl !== false;
    try {
      if (needsBoot) {
        const status = await bootComputerOnce(bootsInFlight.current, targetBotId, () =>
          rpc.computer.boot({ botId: targetBotId }),
        );
        if (!stillThisBoot() || !stillThisBot()) return;
        if (status) {
          commitComputer(status);
          cacheComputerFor(targetBotId, { computer: status });
          known = status;
        }
        takeControl = wantsControl && known?.canControl !== false;
        if (!takeControl) setBootingBotId(null);
      }
      starting = false;
      if (takeControl) {
        expectOwnControlEvent(targetBotId, "computer.takeover.granted");
        const { leaseId } = await rpc.computer
          .takeover({ botId: targetBotId })
          .catch(async (error) => {
            await forgetOwnControlEvent(targetBotId);
            throw error;
          });
        expectOwnControlEvent(targetBotId, "computer.takeover.granted", leaseId);
        if (!stillThisBoot() || !stillThisBot()) return;
      }
      await (takeControl
        ? refreshAfterControlChange(targetBotId)
        : refreshComputerFor(targetBotId));
    } catch (error) {
      if (!stillThisBoot() || !stillThisBot()) return;
      if (starting && errorCode(error) === COMPUTER_BUSY_ERROR) {
        // Another run holds it: the fresh status names the bot instead of a failed boot.
        await bestEffort("read busy computer status", refreshComputerFor(targetBotId, false));
        if (!stillThisBoot() || !stillThisBot()) return;
        if (computerRef.current?.busyBotName) {
          setRefusedBootBotId(targetBotId);
          throw error;
        }
      }
      setComputerError(
        errorText(error, takeControl ? t`Could not take control` : t`Computer failed to boot`),
      );
      setComputerErrorFromScreen(false);
      throw error;
    } finally {
      if (wantsControl) controlRequests.current.delete(targetBotId);
      if (stillThisBoot()) setBootingBotId(null);
    }
  }

  /**
   * After this tab's own take or release, the one screen read starts beside the
   * thread refresh, so a failed refresh still shows the new screen and the live event reads none.
   */
  async function refreshAfterControlChange(targetBotId: string) {
    const shown = activeBotId.current === targetBotId || computerBotIdRef.current === targetBotId;
    const screen = shown ? refreshOwnControlScreen(targetBotId).catch(() => null) : undefined;
    await refreshComputerFor(targetBotId, false).catch(() => undefined);
    await screen;
  }

  async function refreshComputerFor(targetBotId: string, readScreen = true) {
    if (activeBotId.current === targetBotId) {
      await refreshThread(targetBotId, undefined, { readScreen });
      return;
    }
    if (computerBotIdRef.current !== targetBotId) return;
    const status = await rpc.computer.status({ botId: targetBotId });
    if (computerBotIdRef.current !== targetBotId) return;
    commitComputer(status);
    cacheComputerFor(targetBotId, { computer: status });
    if (readScreen) await refreshComputerScreen(targetBotId);
  }

  const [cleaningUpBackup, setCleaningUpBackup] = useState(false);
  /** Asks the bot to inspect large workspace files when backups are skipped. */
  function cleanUpBackup(targetBotId: string, text: string) {
    setCleaningUpBackup(true);
    void rpc.threads
      .send({
        botId: targetBotId,
        clientNonce: newClientId(),
        text,
      })
      .then(() => {
        void refreshThread(targetBotId);
      })
      .catch((error: unknown) => onSendError(errorText(error)))
      .finally(() => setCleaningUpBackup(false));
  }

  const [cleaningUpDisk, setCleaningUpDisk] = useState(false);
  function dismissDiskWarning(targetBotId: string) {
    const current = computerRef.current;
    if (current?.botId === targetBotId) commitComputer({ ...current, diskFullPercent: undefined });
    const cached = computerCacheRef.current.get(targetBotId)?.computer;
    if (cached)
      cacheComputerFor(targetBotId, { computer: { ...cached, diskFullPercent: undefined } });
    return bestEffort(
      "dismiss computer disk warning",
      rpc.computer.dismissDiskWarning({ botId: targetBotId }),
    );
  }
  /** Asks the bot to free up its computer's disk, then lets the warning go. */
  function cleanUpDisk(targetBotId: string) {
    setCleaningUpDisk(true);
    void rpc.threads
      .send({
        botId: targetBotId,
        clientNonce: newClientId(),
        text: t`Your computer's disk is nearly full. Free up space by removing build output and caches you no longer need.`,
      })
      .then(async () => {
        // The refresh must read the dismissal, or it would paint the warning again.
        await dismissDiskWarning(targetBotId);
        void refreshThread(targetBotId);
      })
      .catch((error: unknown) => onSendError(errorText(error)))
      .finally(() => setCleaningUpDisk(false));
  }

  useEffect(() => {
    setComputerOpen(false);
    setComputerError(null);
    setComputerErrorFromScreen(false);
    setComputerBotId(active?.id);
  }, [active?.id]);

  // Showing the bot panel reads a running computer's screen; it never wakes one.
  const panelScreenBotId =
    panel === "settings" && !computerOpen && computer?.state === "running" && !screenUrl
      ? computer.botId
      : undefined;
  useEffect(() => {
    const skipped = skippedPanelScreenRead.current;
    if (!skipped) return;
    if (
      screenUrl ||
      panel !== "settings" ||
      computerOpen ||
      computer?.botId !== skipped ||
      computer?.state !== "running" ||
      activeBotId.current !== skipped
    ) {
      skippedPanelScreenRead.current = null;
    }
  }, [screenUrl, panel, computerOpen, computer?.botId, computer?.state, active?.id]);
  useEffect(() => {
    if (!panelScreenBotId || activeBotId.current !== panelScreenBotId) return;
    if (screenAwaitsRetry.current) return;
    if (skippedPanelScreenRead.current === panelScreenBotId) {
      skippedPanelScreenRead.current = null;
      return;
    }
    void refreshComputerScreen(panelScreenBotId).catch(() => undefined);
  }, [panelScreenBotId]);

  useEffect(() => {
    if (!computer?.busyBotName) {
      setComputerError(null);
      setComputerErrorFromScreen(false);
      setRefusedBootBotId(null);
    }
  }, [computer?.busyBotName]);

  // Opening the computer while its bot was running was refused as busy; boot it once the run
  // ends, or the open window is left on a stopped computer with nothing to press.
  const computerBlockedByRun = computerBusyWithRun(computer, runStatus);
  useEffect(() => {
    if (computerBlockedByRun) return;
    const botId = computer?.botId;
    if (!botId || !computerOpenRef.current || computerBotIdRef.current !== botId) return;
    if (activeBotId.current !== botId) return;
    if (computer.state !== "stopped" && computer.state !== "suspended") return;
    void bootComputer({
      botId,
      takeControl: false,
      force: true,
    }).catch(() => undefined);
  }, [computerBlockedByRun]);

  useEventListener(computerOpen ? document : null, "keydown", (event) => {
    if (
      event.key !== "Escape" ||
      event.repeat ||
      event.defaultPrevented ||
      isComposingKey(event) ||
      hasOpenDismissOverlay(document) ||
      // The chat's own Escape. A field it closed is already out of the page, so its path tells.
      event
        .composedPath()
        .some((node) => node instanceof HTMLElement && node.dataset.besideComputer)
    ) {
      return;
    }
    event.preventDefault();
    setComputerOpen(false);
  });

  const hasControl = userHoldsComputerControl(computer, computerBot?.id);
  useEffect(() => {
    const heartbeatBotId = computerBot?.id ?? active?.id;
    if (!computerOpen || !heartbeatBotId || computer?.state !== "running") return;
    // Only a visible page checks in: a forgotten tab neither keeps the computer awake nor holds
    // control, which lapses about a minute and a half after it was hidden.
    const ping = () => {
      if (document.visibilityState !== "visible") return;
      const lease = inputLease.current;
      inputLease.current = undefined;
      const activity =
        hasControl && lease && lease === computerRef.current?.controlLeaseId
          ? { controlLeaseId: lease, userInput: true }
          : {};
      void rpc.computer.heartbeat({ botId: heartbeatBotId, ...activity }).catch((error) => {
        if (!isRetryableError(error)) window.clearInterval(timer);
      });
    };
    const timer = window.setInterval(
      ping,
      hasControl ? COMPUTER_CONTROL_HEARTBEAT_MS : COMPUTER_HEARTBEAT_MS,
    );
    ping();
    // Coming back checks in at once, so a short visit elsewhere keeps control.
    document.addEventListener("visibilitychange", ping);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", ping);
    };
  }, [
    computerOpen,
    computerBot?.id,
    active?.id,
    computer?.state,
    hasControl,
    computerRef,
    inputLease,
  ]);

  // Control ends with the screen: closing it, switching chats, or leaving the page hands it back.
  // The server tells the holder their lease, from Take control or teaching alike; the hand back
  // names it, so a late one from an old page never ends newer control.
  const heldBotId = hasControl && computerOpen ? computerBot?.id : undefined;
  const heldLeaseId = heldBotId ? computer?.controlLeaseId : undefined;
  const handBack = (botId: string, leaseId: string) =>
    void rpc.computer
      .release({ botId, leaseId }, { context: { keepalive: true } })
      .catch(() => undefined);
  useEventListener(heldBotId && heldLeaseId ? window : null, "pagehide", () => {
    if (heldBotId && heldLeaseId) handBack(heldBotId, heldLeaseId);
  });
  useEffect(() => {
    if (!heldBotId || !heldLeaseId) return;
    return () => handBack(heldBotId, heldLeaseId);
  }, [heldBotId, heldLeaseId]);

  // A control event says the screen is held but not by whom; the status read says, and gives the
  // holder their lease. The event, or this tab's own take, already reads the screen.
  const controlBotNeedsRead =
    computer?.controlHolder === "user" && !computer.controlledByOther && !computer.controlLeaseId
      ? computer.botId
      : undefined;
  useEffect(() => {
    if (!controlBotNeedsRead || !computerOpen) return;
    void refreshComputerFor(controlBotNeedsRead, false).catch(() => undefined);
  }, [controlBotNeedsRead, computerOpen]);

  /** Open the computer view. Only an explicit Take control asks for the lease. */
  async function openComputer(botId?: string, takeControl = false) {
    const id = botId ?? active?.id;
    if (!id) return false;
    const bot = botsRef.current.find((candidate) => candidate.id === id);
    if (!bot) return false;
    computerBotIdRef.current = id;
    setComputerBotId(id);
    const cached = computerCacheRef.current.get(id);
    const targetComputer = computer?.botId === id ? computer : (cached?.computer ?? null);
    const targetScreen = computer?.botId === id ? screenUrl : (cached?.screenUrl ?? null);
    if (computer?.botId !== id) {
      setScreenUrlLoadedBotId(null);
      commitComputer(targetComputer);
      setScreenUrl(targetScreen, id);
    }
    // Reopening during a boot shows it; a second boot would be refused as busy.
    const bootInFlight = bootsInFlight.current.has(id) || targetComputer?.state === "booting";
    setComputerOpen(true);
    computerOpenRef.current = true;
    computerVisible.current = true;
    if (bootInFlight && !takeControl) {
      // An external boot may have finished since this snapshot was cached.
      if (!bootsInFlight.current.has(id)) await refreshComputerFor(id).catch(() => undefined);
      return true;
    }
    const needsTakeover = takeControl && !userHoldsComputerControl(targetComputer, id);
    try {
      await bootComputer({
        botId: id,
        takeControl: needsTakeover,
        force: targetComputer?.state !== "running",
      });
      return true;
    } catch {
      // computerError already set in bootComputer
      return false;
    }
  }
  const openComputerRef = useRef(openComputer);
  openComputerRef.current = openComputer;
  const onOpenComputer = useCallback((botId?: string, takeControl?: boolean) => {
    void openComputerRef.current(botId, takeControl);
  }, []);

  async function releaseComputer(reason?: ComputerReleaseReason) {
    const botId = computerBotIdRef.current ?? activeBotId.current;
    if (!botId) return;
    // Hand back and I'm done end whatever control this person holds on the bot's screen. Nothing
    // changes here until the server answers; the screen then follows its state.
    try {
      const leaseId = computerRef.current?.controlLeaseId ?? ownControlLease(botId);
      if (leaseId) expectOwnControlEvent(botId, "computer.takeover.released", leaseId);
      if (reason !== undefined) expectOwnAnswer(botId);
      await rpc.computer.release({ botId, reason }).catch(async (error) => {
        await forgetOwnControlEvent(botId);
        throw error;
      });
      if (computerBotIdRef.current !== botId && activeBotId.current !== botId) return;
      await refreshAfterControlChange(botId).catch(() => undefined);
      const groupId = activeGroupId.current;
      if (groupId) {
        await refreshGroupThread(groupId).catch(() => undefined);
      }
    } catch {
      if (computerBotIdRef.current !== botId && activeBotId.current !== botId) return;
      setComputerError(t`Could not continue`);
      setComputerErrorFromScreen(false);
    }
  }

  /** Answers a needs-you card from the chat; a failure is the card's to show. */
  async function answerTakeover(
    botId: string,
    runId: string | undefined,
    reason: ComputerReleaseReason,
  ) {
    const leaseId =
      computerRef.current?.botId === botId
        ? (computerRef.current.controlLeaseId ?? ownControlLease(botId))
        : ownControlLease(botId);
    if (leaseId) expectOwnControlEvent(botId, "computer.takeover.released", leaseId);
    expectOwnAnswer(botId);
    await rpc.computer.release({ botId, runId, reason }).catch(async (error) => {
      await forgetOwnControlEvent(botId);
      throw error;
    });
    const groupId = activeGroupId.current;
    await Promise.all([
      computerBotIdRef.current === botId || activeBotId.current === botId
        ? refreshAfterControlChange(botId).catch(() => undefined)
        : undefined,
      // A group card may belong to a bot that is neither open nor active.
      groupId ? refreshGroupThread(groupId).catch(() => undefined) : undefined,
    ]);
  }
  const answerTakeoverRef = useRef(answerTakeover);
  answerTakeoverRef.current = answerTakeover;
  const onReleaseComputer = useCallback(
    (botId: string, runId: string | undefined, reason: ComputerReleaseReason) =>
      answerTakeoverRef.current(botId, runId, reason),
    [],
  );

  const embeddedScreenUrl = embeddableScreenUrl(screenUrl);
  const running = computer?.state === "running";
  const frameError = running && !booting ? screenLoadError : null;
  const hideScreenReadError =
    computerErrorFromScreen && (!running || booting || Boolean(embeddedScreenUrl));
  const screenFailure =
    Boolean(frameError) ||
    Boolean(computerError && !hideScreenReadError && computerErrorFromScreen) ||
    screenMissing({
      state: computer?.state,
      runsOnUserMachine: runsOnUserMachine(computer),
      booting,
      screenUrlLoaded: Boolean(computerBot?.id && screenUrlLoadedBotId === computerBot.id),
      embeddedUrl: embeddedScreenUrl,
    });
  const computerFailure =
    computerError && !hideScreenReadError
      ? computerError
      : (frameError ??
        (screenFailure
          ? t`Screen not connected`
          : !booting && computer?.state === "error"
            ? t`Computer failed to boot`
            : null));
  // Retrying cannot help once the hours are spent; only a plan change can.
  const allowanceUsed = computer?.state !== "running" && isComputerAllowanceUsed(computerFailure);
  const busyBotName =
    !running && refusedBootBotId === computer?.botId ? computer?.busyBotName : null;
  // A force restart replaces the machine, so the screen starts over like an explicit reconnect.
  // This bot's boot still in flight is superseded: its late failure must not mask the new screen.
  const afterComputerRestart = async () => {
    if (!computerBot) return;
    const targetShown =
      computerBotIdRef.current === computerBot.id &&
      (!computerRef.current || computerRef.current.botId === computerBot.id);
    if (!targetShown) {
      // Drop the restarted bot's cached screen even while another bot is shown.
      restartComputerScreen(computerBot.id);
      await refreshComputerFor(computerBot.id);
      return;
    }
    skippedPanelScreenRead.current = computerBot.id;
    if (computerBoot.current?.botId === computerBot.id) computerBoot.current = null;
    setBootingBotId((current) => (current === computerBot.id ? null : current));
    setComputerError(null);
    setComputerErrorFromScreen(false);
    setScreenLoadError(null);
    setScreenUrlLoadedBotId((current) => (current === computerBot.id ? null : current));
    restartComputerScreen(computerBot.id);
    screenAwaitsRetry.current = false;
    resetScreenReconnect();
    await refreshComputerFor(computerBot.id);
  };
  const computerScreenError = computerFailure ? (
    <div role="alert" className="flex flex-col items-center gap-3 px-6 text-center text-body">
      <p className={screenFailure ? "text-muted-foreground" : "text-destructive"}>
        {computerFailure}
      </p>
      <div className="flex items-center gap-1">
        {allowanceUsed ? (
          <Button variant="outline" size="sm" onClick={onUpgrade}>
            <Trans>Upgrade</Trans>
          </Button>
        ) : (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              if (!computerBot) return;
              setScreenLoadError(null);
              setScreenUrlLoadedBotId(null);
              // An explicit retry clears any error and starts the screen's reconnects over;
              // background screen reads clear only their own error.
              screenAwaitsRetry.current = false;
              resetScreenReconnect();
              // A paused guest with a mounted disk can still report running without a screen.
              if (computer?.state === "running" && screenUrl) {
                setComputerError(null);
                setComputerErrorFromScreen(false);
                void refreshComputerScreen(computerBot.id);
              } else
                void bootComputer({
                  botId: computerBot.id,
                  takeControl: false,
                  force: true,
                }).catch(() => undefined);
            }}
          >
            {computer?.state === "running" ? (
              <Trans>Reconnect</Trans>
            ) : (
              <Trans>Restart computer</Trans>
            )}
          </Button>
        )}
        {computerBot &&
        // A screen that will not load on a running computer offers Recover, never a Reset that
        // wipes unsaved work; a failed computer offers whichever repair it has.
        ((screenFailure && computer?.state === "running" && computer.canUpdate) ||
          (computer?.state === "error" && !allowanceUsed)) ? (
          <ComputerMaintenanceActions
            onRestarted={afterComputerRestart}
            botId={computerBot.id}
            computer={computer}
            onChanged={async () => {
              await refreshComputerFor(computerBot.id);
            }}
          />
        ) : computerBot && computer && !allowanceUsed ? (
          <ComputerRestartButton
            variant="menu"
            botId={computerBot.id}
            computer={computer}
            onChanged={afterComputerRestart}
          />
        ) : null}
      </div>
    </div>
  ) : busyBotName ? (
    <p role="status" className="px-6 text-center text-body text-muted-foreground">
      {t`${busyBotName} is using it`}
    </p>
  ) : null;
  // Booting shows inline with the screen's own Close; leaving it lets the boot finish.
  const computerBooting =
    booting || computer?.state === "booting" ? (
      <span className="flex flex-col items-center gap-3">
        <Spinner aria-hidden className="size-5 motion-reduce:animate-none" />
        {t`Booting live desktop…`}
        {computerBot && computer ? (
          <ComputerRestartButton
            botId={computerBot.id}
            computer={computer}
            onChanged={afterComputerRestart}
          />
        ) : null}
      </span>
    ) : null;
  const computerPreviewScreen =
    !computerOpen &&
    !runsOnUserMachine(computer) &&
    computer?.state === "running" &&
    Boolean(embeddedScreenUrl) &&
    !computerScreenError;
  const showingRecoveryHint =
    !computerOpen &&
    !runsOnUserMachine(computer) &&
    !computerPreviewScreen &&
    !computerScreenError &&
    showComputerRecoveryHint;
  /** The screen as both the bot panel and the full-screen computer show it. */
  const screenProps = {
    computer,
    booting,
    embeddedScreenUrl,
    screenFrameKey: state.screenFrameKey,
    heldScreen: state.heldScreen,
    screenFrameRef: state.setScreenFrame,
    computerScreenError,
    computerBooting,
    onComputerRestarted: afterComputerRestart,
  };
  /** The bot panel's computer for `bot`, apart from settings and recovery, which the shell owns. */
  function panelProps(bot: Bot) {
    return {
      ...screenProps,
      bot,
      computerOpen,
      embeddedScreenUrl: panel === "settings" ? embeddedScreenUrl : null,
      showingRecoveryHint,
      showComputerRecoveryHint,
      onRecoveryDismissed: releaseComputerRecovery,
      onOpen: () => void openComputer(),
      cleaningUpBackup,
      onCleanUpBackup: (prompt: string) => cleanUpBackup(bot.id, prompt),
      cleaningUpDisk,
      onCleanUpDisk: () => cleanUpDisk(bot.id),
      onDismissDiskWarning: () => void dismissDiskWarning(bot.id),
    };
  }

  /** The full-screen computer for `bot`, apart from teaching, the open run and the chat beside it. */
  function overlayProps(bot: Bot) {
    return {
      ...screenProps,
      bot,
      computerViewport: state.computerViewport,
      screenReady: state.screenReady,
      hasControl,
      onRelease: releaseComputer,
      onTakeControl: () => void openComputer(bot.id, true),
      onStart: () => void openComputer(bot.id),
      onClose: () => setComputerOpen(false),
    };
  }

  return {
    computerBot,
    openComputer,
    onOpenComputer,
    onReleaseComputer,
    releaseComputer,
    refreshComputerFor,
    holdComputerRecovery,
    releaseComputerRecovery,
    showComputerRecoveryHint,
    showingRecoveryHint,
    embeddedScreenUrl,
    hasControl,
    computerScreenError,
    computerBooting,
    screenProps,
    panelProps,
    overlayProps,
  };
}
