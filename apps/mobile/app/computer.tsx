import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { ComputerMode, ComputerReleaseReason } from "@rakazo/contracts";
import { isComputerAllowanceUsed } from "@rakazo/contracts";
import type { ScreenPageState } from "@rakazo/core";
import {
  COMPUTER_CONTROL_HEARTBEAT_MS,
  COMPUTER_HEARTBEAT_MS,
  createScreenReconnect,
  displayName,
  isRetryableError,
  screenProbeUrl,
  waitForScreenPage,
} from "@rakazo/core";
import { computerPreviewPlaceholder } from "@rakazo/i18n/computer-preview";
import { computerLabel } from "@rakazo/i18n/computer-usage";
import { useKeepAwake } from "expo-keep-awake";
import { useLocalSearchParams, useRouter } from "expo-router";
import type { RefObject } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  AppState,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import {
  initialWindowMetrics,
  SafeAreaProvider,
  SafeAreaView,
} from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import { ComputerControlBar } from "../components/computers/computer-control-bar";
import type { ComputerKeyboardBarHandle } from "../components/computers/computer-keyboard-bar";
import { ComputerKeyboardBar } from "../components/computers/computer-keyboard-bar";
import { ComputerModePicker } from "../components/computers/computer-mode-picker";
import { GlassIconButton } from "../components/native/glass-icon-button";
import { NativeActionButton } from "../components/native/native-action-button";
import { currentApiBase, rpc } from "../lib/api/api";
import { errorText } from "../lib/api/user-error";
import { stacksAtTextScale } from "../lib/appearance/text-scale";
import {
  COMPUTER_LIFECYCLE_TIMEOUT_MS,
  controlLabel,
  embeddableScreenUrl,
  fromScreenPage,
  isControlScreenUrl,
  isProxiedScreenPage,
  nextLoadedScreenUrl,
  retainScreenSource,
  screenPageState,
  screenPageStatus,
  screenStreamKey,
} from "../lib/computers/computer";
import type { ComputerKeyboardCommand } from "../lib/computers/computer-keyboard";
import {
  computerKeyboardReadiness,
  computerKeyboardReadyProbe,
  computerKeyboardScript,
  createComputerKeyboardBridge,
  NATIVE_COMPUTER_KEYBOARD_BOOT,
} from "../lib/computers/computer-keyboard";
import { useComputerBoot } from "../lib/computers/use-computer-boot";
import { tabletopLayout } from "../lib/layout/fold-layout";
import { useFoldRegions } from "../lib/layout/fold-regions";
import { useSideInsets } from "../lib/layout/side-insets";
import { useMobileTokens } from "../lib/native/native";
import { iosAtLeast } from "../lib/native/native-controls";
import { useScreenHeader } from "../lib/navigation/screen-header";
import { useAppForeground } from "../lib/platform/app-foreground";

export default function Computer() {
  const sideInsets = useSideInsets();
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const router = useRouter();
  const windowSize = useWindowDimensions();
  const stacked = stacksAtTextScale(windowSize.fontScale);
  const folds = useFoldRegions();
  const { botId, name: nameParam } = useLocalSearchParams<{ botId?: string; name?: string }>();
  const name = displayName(nameParam, t`Bot`);
  const foreground = useAppForeground();
  const {
    computer,
    setComputer,
    screenUrl,
    setScreenUrl,
    error,
    setError,
    readyBotId,
    setReadyBotId,
    booting,
    setBootingCount,
    bootFailed,
    setBootFailed,
    refreshController,
    bootComputer,
  } = useComputerBoot(botId);
  const [cleaningUp, setCleaningUp] = useState(false);
  const [screenError, setScreenError] = useState<string | null>(null);
  const [screenOriginError, setScreenOriginError] = useState(false);
  const [switchingCount, setSwitchingCount] = useState(0);
  const switching = switchingCount > 0;
  const [computerOpen, setComputerOpen] = useState(false);
  // The keyboard closes on the Hand back tap, not when the server answers.
  const [releasing, setReleasing] = useState(false);
  const autoBooted = useRef<string | null>(null);
  const screenWebViewRef = useRef<WebView<object>>(null);
  const keyboardBarRef = useRef<ComputerKeyboardBarHandle>(null);
  const keyboardGate = useRef({
    key: "",
    session: 0,
    bridge: createComputerKeyboardBridge(),
  });
  const heldScreenUrl = useRef<string | null>(null);
  // Bumped to load the screen page again after the app returns from the background or the
  // WebView loses its renderer; either can leave the stream black until it reconnects.
  const [screenReload, setScreenReload] = useState(0);

  const hasControl =
    computer?.controlHolder === "user" &&
    computer.controlBotId === botId &&
    !computer.controlledByOther;
  const reachableScreenUrl = embeddableScreenUrl(screenUrl, currentApiBase());
  // The status says control ended before the view link arrives. The old link would be refused,
  // or reconnect with input on, so the screen waits for the new one.
  const embeddedScreenUrl =
    reachableScreenUrl && (hasControl || !isControlScreenUrl(reachableScreenUrl))
      ? reachableScreenUrl
      : null;
  // Every screen URL read rotates its token, so only a different stream earns a fresh load.
  // Clearing on a rotated token reloaded a screen this device cannot reach every few seconds,
  // and each reload blanked the preview in place of the error.
  const embeddedScreenStream = embeddedScreenUrl ? screenStreamKey(embeddedScreenUrl) : null;
  useEffect(() => setScreenError(null), [embeddedScreenStream]);
  // Without a WebView a dropped URL never fails on its own, so say so instead of a dead preview.
  const unreachableScreen =
    computer?.state === "running" && Boolean(screenUrl) && !reachableScreenUrl;

  // Propped open like a laptop, the desktop stays above the fold and the keys go below it.
  const tabletop = hasControl ? tabletopLayout(windowSize.width, windowSize.height, folds) : null;
  const screenVisible =
    computerOpen && computer?.state === "running" && Boolean(embeddedScreenUrl) && !screenError;
  const loadedScreenUrl = nextLoadedScreenUrl(
    heldScreenUrl.current,
    embeddedScreenUrl,
    screenVisible,
  );
  heldScreenUrl.current = loadedScreenUrl;
  // The gate follows the page the WebView actually loaded. A capability refresh that
  // does not reload that page must not open a session the bridge will never acknowledge.
  const keyboardSurfaceKey = `${computerOpen}:${hasControl}:${screenReload}:${loadedScreenUrl ?? ""}`;
  if (keyboardGate.current.key !== keyboardSurfaceKey) {
    keyboardGate.current = {
      key: keyboardSurfaceKey,
      session: keyboardGate.current.session + 1,
      bridge: createComputerKeyboardBridge(),
    };
  }
  const keyboardSession = String(keyboardGate.current.session);
  const [keyboardPaste, setKeyboardPaste] = useState<{ session: string; paste: boolean } | null>(
    null,
  );

  useEffect(() => {
    if (!computerOpen || !hasControl || !loadedScreenUrl) return;
    const gate = keyboardGate.current;
    if (gate.bridge.isReady()) return;
    const webView = screenWebViewRef.current;
    if (!webView) return;
    webView.injectJavaScript(computerKeyboardReadyProbe(String(gate.session)));
  }, [computerOpen, hasControl, loadedScreenUrl, embeddedScreenUrl, keyboardSession]);

  function injectKeyboardCommands(commands: ComputerKeyboardCommand[]) {
    const webView = screenWebViewRef.current;
    if (!webView) return;
    for (const command of commands) webView.injectJavaScript(computerKeyboardScript(command));
  }

  const label = computerLabel(computer?.mode, name);

  useScreenHeader({ title: label });

  const refresh = refreshController.refresh;

  useEffect(() => {
    setComputer(null);
    setScreenUrl(null);
    setScreenError(null);
    setScreenOriginError(false);
    setError(null);
    setReadyBotId(null);
    setBootingCount(0);
    setBootFailed(false);
    setSwitchingCount(0);
    setComputerOpen(false);
    autoBooted.current = null;
    if (botId) refreshController.start();
    return () => refreshController.dispose();
  }, [botId, refreshController]);

  // The computer status poll and the live WebView are expensive; neither should
  // run while the app is in the background.
  useEffect(() => {
    if (!botId) return;
    if (foreground) refreshController.resume();
    else refreshController.pause();
  }, [botId, foreground, refreshController]);

  useEffect(() => {
    if (!botId || readyBotId !== botId || switching) return;
    if (computer?.state === "booting" || computer?.state === "suspended") return;
    if (autoBooted.current === botId) return;
    autoBooted.current = botId;
    void bootComputer({
      takeControl: false,
      showProgress: computer?.state !== "running",
      force: true,
    }).catch(() => undefined);
  }, [readyBotId, botId, computer?.state, switching]);

  const reloadScreen = useCallback(async () => {
    await refresh().catch(() => undefined);
    heldScreenUrl.current = null;
    setScreenError(null);
    setScreenReload((count) => count + 1);
  }, [refresh]);

  // A screen that drops after connecting loads again by itself now and then; the load goes
  // through the screen's full authorization, so a revoked one stays closed.
  // One reconnect at a time: once its reload is on its way, the same drop's further reports
  // must not start another.
  const screenReconnecting = useRef(false);
  // Each bot's screen has its own reconnect budget, so a committed switch of bots starts a
  // fresh one. useMemo ties the new budget to a committed render: a render that never
  // commits, such as a suspended transition toward another bot that is then cancelled,
  // leaves the screen on screen with its budget.
  const screenReconnect = useMemo(() => createScreenReconnect(), [botId]);
  const screenReconnectTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const screenReconnectWait = useRef<AbortController | null>(null);
  const currentScreenUrl = useRef<string | null>(null);
  currentScreenUrl.current = loadedScreenUrl ?? embeddedScreenUrl;
  const onScreenState = useCallback(
    (state: ScreenPageState) => {
      const next = screenReconnect.report(state);
      if (next !== "reconnect") {
        // A drop that won't reconnect by itself shows why, with Retry.
        const failed = next === "error";
        setScreenOriginError(failed);
        setScreenError(
          !failed
            ? null
            : state === "failed"
              ? t`Could not connect to the computer screen`
              : t`The screen connection closed.`,
        );
        return;
      }
      // One reconnect at a time: while its reload is still on its way, further reports of the
      // same drop only describe it again and must not start a second reload.
      if (screenReconnecting.current) return;
      screenReconnecting.current = true;
      clearTimeout(screenReconnectTimer.current);
      screenReconnectWait.current?.abort();
      const wait = new AbortController();
      screenReconnectWait.current = wait;
      const url = currentScreenUrl.current;
      const delay = screenReconnect.delayMs();
      screenReconnectTimer.current = setTimeout(() => {
        // Wait out an API that can't be reached, so the one reconnect isn't spent on it; the
        // reload then shows whatever the page answers.
        // Only the proxy answers probes; another screen is loaded again straight away.
        const probe = url && isProxiedScreenPage(url) ? screenProbeUrl(url) : null;
        void waitForScreenPage(
          async (signal) => (probe ? screenPageStatus(probe, fetch, signal) : 200),
          { signal: wait.signal },
        ).then((outcome) => {
          if (outcome === "cancelled") {
            screenReconnecting.current = false;
            return;
          }
          void reloadScreen();
        });
      }, delay);
    },
    [reloadScreen, screenReconnect, t],
  );
  const onScreenLoadStart = useCallback(() => {
    screenReconnecting.current = false;
    screenReconnect.loaded();
  }, [screenReconnect]);
  // Closing the screen, leaving the app, switching bots or a new screen URL (taking or
  // releasing control) cancels a pending reconnect.
  useEffect(
    () => () => {
      screenReconnectWait.current?.abort();
      clearTimeout(screenReconnectTimer.current);
      screenReconnecting.current = false;
    },
    // A renewed link for the same screen keeps the page and the pending reconnect.
    [
      botId,
      computerOpen,
      foreground,
      embeddedScreenUrl ? screenStreamKey(embeddedScreenUrl) : null,
    ],
  );

  useEffect(() => {
    if (!computerOpen) return;
    let backgrounded = false;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "background") backgrounded = true;
      if (state !== "active" || !backgrounded) return;
      backgrounded = false;
      void reloadScreen();
    });
    return () => subscription.remove();
  }, [computerOpen, reloadScreen]);

  useEffect(() => {
    if (!botId || !foreground || computer?.state !== "running") return;
    // A refused heartbeat (403, 404, 426...) stops until the computer's state changes.
    const ping = () =>
      void rpc("computer/heartbeat", { botId }).catch((error: unknown) => {
        if (!isRetryableError(error)) clearInterval(timer);
      });
    // Control lasts only while the app checks in, so the person holding it checks in often.
    const timer = setInterval(
      ping,
      hasControl ? COMPUTER_CONTROL_HEARTBEAT_MS : COMPUTER_HEARTBEAT_MS,
    );
    ping();
    return () => clearInterval(timer);
  }, [botId, computer?.state, foreground, hasControl]);

  // Control ends with the screen: closing it, switching bots, or leaving hands it back. The
  // server tells the holder their lease, and the hand back names it, so a late one from an old
  // screen never ends newer control.
  const heldBotId = hasControl && computerOpen ? botId : undefined;
  const heldLeaseId = heldBotId ? computer?.controlLeaseId : undefined;
  useEffect(() => {
    if (!heldBotId || !heldLeaseId) return;
    return () => {
      void rpc("computer/release", { botId: heldBotId, leaseId: heldLeaseId }).catch(
        () => undefined,
      );
    };
  }, [heldBotId, heldLeaseId]);

  /** Open the full window. Only an explicit Take control asks for the lease. */
  async function openComputer({ takeControl }: { takeControl: boolean }) {
    if (!botId) return;
    const needsTakeover = takeControl && !hasControl;
    try {
      const opened = await bootComputer({
        takeControl: needsTakeover,
        showProgress: needsTakeover || computer?.state !== "running",
        force: computer?.state !== "running",
      });
      if (!opened || !refreshController.isActive()) return;
      setComputerOpen(true);
      setScreenError(null);
    } catch {
      // error already set
    }
  }

  function dismissDiskWarning() {
    setComputer((current) => current && { ...current, diskFullPercent: undefined });
    void rpc("computer/dismissDiskWarning", { botId: botId ?? "" }).catch(() => undefined);
  }

  async function cleanUpDisk() {
    setCleaningUp(true);
    try {
      await rpc("threads/send", {
        botId: botId ?? "",
        text: t`Your computer's disk is nearly full. Free up space by removing build output and caches you no longer need.`,
      });
      dismissDiskWarning();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setCleaningUp(false);
    }
  }

  /** Ends control and stays in the full window, view-only. Close is what leaves it. */
  async function releaseComputer(reason?: ComputerReleaseReason, leaseId?: string) {
    if (!botId || !refreshController.isActive()) return;
    const action = refreshController.beginAction();
    setReleasing(true);
    try {
      // Without a lease, this ends whatever control this person holds on the bot's screen.
      await rpc("computer/release", { botId, reason, leaseId });
      if (!action.isActive()) return;
      // The link in hand was issued for the control that just ended.
      refreshController.invalidateScreen();
      await action.refresh().catch(() => {
        // The server has ended control, so a failed read must not leave the control view up.
        // Newer control than the lease this answer named is still held.
        if (!action.isActive()) return;
        setComputer((current) =>
          !current || (leaseId !== undefined && current.controlLeaseId !== leaseId)
            ? current
            : {
                ...current,
                controlHolder: "none",
                controlBotId: null,
                controlLeaseId: undefined,
              },
        );
      });
    } catch {
      if (action.isActive()) {
        setScreenOriginError(false);
        setScreenError(t`Could not continue`);
      }
    } finally {
      setReleasing(false);
      action.finish();
    }
  }

  async function setComputerMode(mode: ComputerMode) {
    if (!botId || !refreshController.isActive() || mode === computer?.mode) return;
    const action = refreshController.beginAction();
    setSwitchingCount((count) => count + 1);
    setError(null);
    try {
      if (hasControl) {
        await rpc("computer/release", {
          botId,
          reason: computer?.takeoverRequested ? "skipped" : undefined,
        });
      }
      if (!action.isActive()) return;
      await rpc("bots/setComputer", { botId, mode }, { timeoutMs: COMPUTER_LIFECYCLE_TIMEOUT_MS });
      if (!action.isActive()) return;
      setComputer(null);
      setScreenUrl(null);
      autoBooted.current = null;
      await action.refresh();
    } catch (err) {
      if (!action.isActive()) return;
      setError(errorText(err, t`Could not switch computer`));
    } finally {
      if (action.isActive()) setSwitchingCount((count) => count - 1);
      action.finish();
    }
  }

  /** Android Back: the keyboard closes first, and control never ends without asking. */
  function onWindowBack() {
    if (!hasControl) {
      setComputerOpen(false);
      return;
    }
    if (releasing || keyboardBarRef.current?.closeKeyboard()) return;
    // A native alert can outlive this control, so its answer names the lease it was asked about.
    const leaseId = computer?.controlLeaseId;
    const cancel = { text: t`Cancel`, style: "cancel" as const };
    Alert.alert(
      t`Exit control?`,
      undefined,
      computer?.takeoverRequested
        ? [
            cancel,
            { text: t`Skip`, onPress: () => void releaseComputer("skipped", leaseId) },
            { text: t`I’m done`, onPress: () => void releaseComputer("done", leaseId) },
          ]
        : [
            cancel,
            { text: t`Exit control`, onPress: () => void releaseComputer(undefined, leaseId) },
          ],
      { cancelable: true },
    );
  }

  const keyboardBar = hasControl ? (
    <ComputerKeyboardBar
      ref={keyboardBarRef}
      active={computerOpen && !releasing}
      keyboardSession={keyboardSession}
      pasteSupport={keyboardPaste?.session === keyboardSession ? keyboardPaste.paste : null}
      onCommand={(command) => {
        injectKeyboardCommands(keyboardGate.current.bridge.push(command));
      }}
    />
  ) : null;
  const placeholder =
    (computer?.state === "running" || !screenOriginError ? screenError : null) ??
    (unreachableScreen
      ? t`Could not load the desktop. This device cannot reach the screen URL.`
      : computerPreviewPlaceholder(computer?.state, booting, "takeControl"));
  // Booting shows in the preview; the header and Back stay, and leaving lets the boot finish.
  const bootPending = booting || computer?.state === "booting";
  // Retrying cannot help once the hours are spent; only a plan change can.
  const allowanceUsed = computer?.state !== "running" && isComputerAllowanceUsed(error);
  const canRetry = !allowanceUsed && !bootPending && (bootFailed || computer?.state === "error");
  const screenRetry =
    unreachableScreen ||
    (computer?.state === "running" && screenOriginError && Boolean(screenError));
  const retryScreenAction = screenRetry ? (
    <NativeActionButton
      style={{ marginBottom: 16 }}
      label={t`Retry screen`}
      prominence="primary"
      size="default"
      onPress={() => {
        // A pressed retry starts the screen's reconnects over, with their whole budget.
        screenReconnect.reset();
        void reloadScreen();
      }}
    />
  ) : null;

  return (
    // The full window's Modal is a child of this scroll view. A tap there, on Close or on the
    // native keyboard bar, must never just dismiss the computer keyboard; only the bar closes it.
    <ScrollView
      style={[{ flex: 1, backgroundColor: tokens.background }, sideInsets]}
      contentContainerStyle={{ padding: 24 }}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="always"
    >
      {canRetry && computer?.state !== "running" ? (
        <View style={{ gap: 8, marginBottom: 16 }}>
          <Text style={{ color: tokens.destructive, fontSize: 17, fontWeight: "600" }}>
            {t`Couldn't start the computer`}
          </Text>
          <Text style={{ color: tokens.mutedForeground }}>
            {t`Something went wrong while it was starting. Try again in a moment.`}
          </Text>
          {error ? (
            <Text style={{ color: tokens.mutedForeground, fontSize: 13 }}>{error}</Text>
          ) : null}
        </View>
      ) : error || canRetry ? (
        <Text style={{ color: tokens.mutedForeground, marginBottom: 12 }}>
          {error ?? t`Something went wrong while it was starting. Try again in a moment.`}
        </Text>
      ) : null}
      {retryScreenAction}
      {allowanceUsed ? (
        <NativeActionButton
          label={t`Upgrade`}
          prominence="primary"
          size="default"
          style={{ marginBottom: 16 }}
          onPress={() => router.push("/billing")}
        />
      ) : null}
      {canRetry ? (
        <NativeActionButton
          label={t`Try again`}
          prominence="primary"
          size="default"
          style={{ marginBottom: 16 }}
          onPress={() =>
            void bootComputer({ takeControl: false, showProgress: true, force: true }).catch(
              () => undefined,
            )
          }
        />
      ) : null}
      <View
        style={{
          height: 360,
          minHeight: 220,
          borderRadius: 14,
          overflow: "hidden",
          backgroundColor: tokens.card,
        }}
      >
        {computerOpen ? (
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
            <Text style={{ color: tokens.mutedForeground }}>{t`Open in full window`}</Text>
          </View>
        ) : foreground && computer?.state === "running" && embeddedScreenUrl && !screenError ? (
          <ScreenWebView
            key={screenReload}
            url={embeddedScreenUrl}
            interactive={false}
            onScreenState={onScreenState}
            onLoadStart={onScreenLoadStart}
            onRendererLost={() => void reloadScreen()}
            onError={() => {
              refreshController.invalidateScreen();
              setScreenOriginError(true);
              setScreenError(
                t`Could not load the desktop. This device cannot reach the screen URL.`,
              );
            }}
          />
        ) : (
          <View
            style={{
              flex: 1,
              alignItems: "center",
              justifyContent: "center",
              gap: 12,
              padding: 16,
            }}
          >
            {bootPending ? <ActivityIndicator size="large" color={tokens.mutedForeground} /> : null}
            <Text style={{ color: tokens.mutedForeground, textAlign: "center" }}>
              {placeholder}
            </Text>
          </View>
        )}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={bootPending ? placeholder : t`Open computer`}
          accessibilityState={{ disabled: bootPending, busy: bootPending }}
          disabled={bootPending}
          onPress={() => void openComputer({ takeControl: false })}
          style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}
        />
      </View>
      <View
        style={{
          marginTop: 16,
          flexDirection: stacked ? "column" : "row",
          alignItems: stacked ? "flex-start" : "center",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <Text
          style={{
            color: tokens.mutedForeground,
            ...(stacked ? { alignSelf: "stretch" } : { flex: 1 }),
          }}
        >
          {controlLabel(computer, name)}
        </Text>
        {hasControl ? (
          <ComputerReleaseActions
            takeoverRequested={computer?.takeoverRequested ?? false}
            onRelease={releaseComputer}
          />
        ) : (
          <NativeActionButton
            label={t`Take control`}
            prominence="secondary"
            disabled={bootPending}
            style={{ alignSelf: "center" }}
            onPress={() => void openComputer({ takeControl: true })}
          />
        )}
      </View>
      {computer?.diskFullPercent !== undefined ? (
        <View
          style={{
            marginTop: 16,
            flexDirection: stacked ? "column" : "row",
            alignItems: stacked ? "flex-start" : "center",
            gap: 12,
          }}
        >
          <Text
            style={{ color: tokens.warning, ...(stacked ? { alignSelf: "stretch" } : { flex: 1 }) }}
          >
            {t`Computer is ${ph({ percent: computer.diskFullPercent })}% full`}
          </Text>
          <NativeActionButton label={t`Dismiss`} prominence="plain" onPress={dismissDiskWarning} />
          <NativeActionButton
            label={t`Clean up`}
            prominence="secondary"
            busy={cleaningUp}
            onPress={() => void cleanUpDisk()}
          />
        </View>
      ) : null}
      <ComputerModePicker
        // Restacking the row above leaves the native picker at its old measured height; remount it.
        key={stacked ? "stacked" : "row"}
        value={computer?.mode}
        disabled={switching || bootPending}
        onChange={(mode) => void setComputerMode(mode)}
      />

      <Modal
        visible={computerOpen}
        animationType="fade"
        presentationStyle="fullScreen"
        supportedOrientations={["portrait", "landscape-left", "landscape-right"]}
        onRequestClose={onWindowBack}
      >
        <SafeAreaProvider initialMetrics={initialWindowMetrics}>
          {computerOpen && hasControl ? <KeepComputerAwake /> : null}
          <KeyboardAvoidingView
            behavior="height"
            enabled={!tabletop}
            style={{ flex: 1, backgroundColor: tokens.background }}
          >
            {hasControl ? null : (
              <SafeAreaView
                edges={["top", "left", "right"]}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                  borderBottomWidth: iosAtLeast(26) ? 0 : 1,
                  borderBottomColor: tokens.border,
                  paddingHorizontal: 14,
                  paddingVertical: 4,
                }}
              >
                <View
                  style={{
                    flex: 1,
                    minWidth: 0,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      flexShrink: 1,
                      color: tokens.foreground,
                      fontSize: 15.5,
                      fontWeight: "500",
                    }}
                  >
                    {label}
                  </Text>
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <NativeActionButton
                    label={t`Take control`}
                    prominence="secondary"
                    fill={false}
                    style={{ alignSelf: "center" }}
                    onPress={() =>
                      void bootComputer({ takeControl: true, showProgress: false }).catch(
                        () => undefined,
                      )
                    }
                  />
                  <GlassIconButton
                    accessibilityLabel={t`Close computer`}
                    onPress={() => setComputerOpen(false)}
                    ios="xmark"
                    android="close"
                    size={36}
                    iconSize={16}
                  />
                </View>
              </SafeAreaView>
            )}
            {/* The header carries the top inset until control hides it. */}
            <SafeAreaView edges={hasControl ? ["top", "left", "right"] : []} style={{ flex: 1 }}>
              {hasControl && computer?.shared ? (
                <Text
                  testID="computer-shared-browser"
                  style={[styles.sharedBrowser, { color: tokens.mutedForeground }]}
                >
                  {t`Sites you sign in to stay signed in for everyone in this space`}
                </Text>
              ) : null}
              <View style={{ flex: 1, backgroundColor: tokens.card }}>
                {foreground && loadedScreenUrl ? (
                  <ScreenWebView
                    key={screenReload}
                    url={loadedScreenUrl}
                    interactive={hasControl}
                    nativeKeyboard={hasControl}
                    keyboardSession={keyboardSession}
                    webViewRef={screenWebViewRef}
                    onKeyboardMessage={(data) => {
                      const gate = keyboardGate.current;
                      const readiness = computerKeyboardReadiness(data, String(gate.session));
                      if (!readiness) return;
                      setKeyboardPaste({ session: String(gate.session), paste: readiness.paste });
                      injectKeyboardCommands(gate.bridge.ready());
                    }}
                    onScreenState={onScreenState}
                    onLoadStart={onScreenLoadStart}
                    onRendererLost={() => void reloadScreen()}
                    onError={() => {
                      refreshController.invalidateScreen();
                      setScreenOriginError(true);
                      setScreenError(
                        t`Could not load the desktop. This device cannot reach the screen URL.`,
                      );
                    }}
                  />
                ) : (
                  <View
                    style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 16 }}
                  >
                    <Text style={{ color: tokens.mutedForeground, textAlign: "center" }}>
                      {placeholder}
                    </Text>
                    {retryScreenAction}
                  </View>
                )}
                {hasControl ? (
                  <ComputerControlBar
                    takeoverRequested={computer?.takeoverRequested ?? false}
                    onRelease={(reason) => void releaseComputer(reason)}
                    onClose={() => setComputerOpen(false)}
                  />
                ) : null}
              </View>
            </SafeAreaView>
            {tabletop ? (
              // A fixed lower half, so the keyboard lifts the bar without pushing the desktop.
              <View style={{ height: windowSize.height - tabletop.top, paddingTop: tabletop.gap }}>
                <KeyboardAvoidingView
                  behavior="height"
                  style={{ flex: 1, justifyContent: "flex-end" }}
                >
                  {keyboardBar}
                </KeyboardAvoidingView>
              </View>
            ) : (
              keyboardBar
            )}
          </KeyboardAvoidingView>
        </SafeAreaProvider>
      </Modal>
    </ScrollView>
  );
}

function KeepComputerAwake() {
  useKeepAwake("rakazo-computer-control");
  return null;
}

function ComputerReleaseActions({
  takeoverRequested,
  onRelease,
}: {
  takeoverRequested: boolean;
  onRelease: (reason?: ComputerReleaseReason) => Promise<void>;
}) {
  const { t } = useLingui();
  const actions: Array<{ label: string; reason?: ComputerReleaseReason; primary?: boolean }> =
    takeoverRequested
      ? [
          { label: t`Skip`, reason: "skipped" },
          { label: t`I’m done`, reason: "done", primary: true },
        ]
      : [{ label: t`Hand back control` }];
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      {actions.map((action) => (
        <NativeActionButton
          key={action.label}
          label={action.label}
          prominence={action.primary ? "primary" : "secondary"}
          fill={false}
          style={{ alignSelf: "center" }}
          onPress={() => void onRelease(action.reason)}
        />
      ))}
    </View>
  );
}

function ScreenWebView({
  url,
  interactive,
  nativeKeyboard = false,
  keyboardSession,
  webViewRef,
  onKeyboardMessage,
  onScreenState,
  onLoadStart,
  onRendererLost,
  onError,
}: {
  url: string;
  interactive: boolean;
  nativeKeyboard?: boolean;
  keyboardSession?: string;
  webViewRef?: RefObject<WebView<object> | null>;
  onKeyboardMessage?: (data: string) => void;
  onScreenState?: (state: ScreenPageState) => void;
  onLoadStart?: () => void;
  onRendererLost?: () => void;
  onError: () => void;
}) {
  const tokens = useMobileTokens();
  const sourceUrl = useRef(url);
  sourceUrl.current = retainScreenSource(sourceUrl.current, url);
  const loadedSource = sourceUrl.current;
  const loadedPageUrl = useRef<string | null>(null);
  const reportStarted = useRef(false);
  const reportCallback = useRef(onScreenState);
  reportCallback.current = onScreenState;
  useEffect(() => {
    reportStarted.current = false;
  }, [loadedSource, nativeKeyboard]);
  // Only proxy pages report their state; one that never starts shows as failed.
  const pageLoad = useMemo(() => ({}), [loadedSource, nativeKeyboard]);
  useTimeout(
    () => {
      if (!reportStarted.current) reportCallback.current?.("failed");
    },
    isProxiedScreenPage(loadedSource) ? 15_000 : null,
    pageLoad,
  );
  return (
    <WebView
      ref={webViewRef}
      // Reload when control enables the native keyboard. The boot script only
      // runs on load, and a view-only page never attaches the key bridge.
      key={`${nativeKeyboard ? "keys" : "view"}:${sourceUrl.current}`}
      source={{ uri: sourceUrl.current }}
      injectedJavaScriptBeforeContentLoaded={
        nativeKeyboard ? NATIVE_COMPUTER_KEYBOARD_BOOT : undefined
      }
      injectedJavaScript={
        nativeKeyboard && keyboardSession ? computerKeyboardReadyProbe(keyboardSession) : undefined
      }
      onMessage={(event) => {
        const state = fromScreenPage(
          event.nativeEvent.url,
          sourceUrl.current,
          loadedPageUrl.current,
        )
          ? screenPageState(event.nativeEvent.data)
          : null;
        if (state) {
          if (state !== "loading") reportStarted.current = true;
          onScreenState?.(state);
        } else if (nativeKeyboard) onKeyboardMessage?.(event.nativeEvent.data);
      }}
      onLoadStart={(event) => {
        loadedPageUrl.current = event?.nativeEvent?.url ?? null;
        onLoadStart?.();
      }}
      style={{ flex: 1, backgroundColor: tokens.background }}
      pointerEvents={interactive ? "auto" : "none"}
      // A view-only screen is a picture: keep its page, including the hidden keyboard field,
      // out of VoiceOver and TalkBack.
      accessibilityElementsHidden={!interactive}
      importantForAccessibility={interactive ? "auto" : "no-hide-descendants"}
      javaScriptEnabled
      domStorageEnabled
      keyboardDisplayRequiresUserAction={false}
      allowsInlineMediaPlayback
      mediaPlaybackRequiresUserAction={false}
      originWhitelist={["*"]}
      mixedContentMode="always"
      setSupportMultipleWindows={false}
      // The page never moves or zooms under the remote desktop's own gestures. iOS has no zoom
      // prop here: the screen page's viewport and gesture lock hold it there.
      scrollEnabled={false}
      bounces={false}
      overScrollMode="never"
      setBuiltInZoomControls={false}
      setDisplayZoomControls={false}
      onError={onError}
      onHttpError={onError}
      onRenderProcessGone={onRendererLost}
      onContentProcessDidTerminate={onRendererLost}
    />
  );
}

const styles = StyleSheet.create({
  sharedBrowser: { fontSize: 12, paddingHorizontal: 14, paddingBottom: 4 },
});
