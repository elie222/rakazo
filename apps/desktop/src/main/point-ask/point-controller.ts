import { randomUUID } from "node:crypto";
import type {
  LiveConsent,
  RakazoDesktopPointAskState,
  RakazoDesktopPointBot,
  RakazoDesktopPointSource,
} from "@rakazo/contracts";
import { abortableDelay, deadlineSignal } from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { BrowserWindow } from "electron";
import { t } from "../i18n.js";
import type { LiveWindowTarget, ScreenPermissionApi } from "../this-computer/host-screen.js";
import type { LinuxPlacer } from "./linux-placer.js";
import type { PointBackend } from "./point-backend.js";
import type { Shot, ShotSize } from "./point-capture.js";
import { capturePointRegion, MIN_REGION } from "./point-capture.js";
import type { Point, PointDisplay, Rect } from "./point-geometry.js";
import {
  COMPOSER_SIZE,
  cardNow,
  cardOf,
  clipTo,
  composerBounds,
  contains,
  displayAt,
  displayLayout,
  frameOf,
  globalToOverlay,
  inside,
  overlayToGlobal,
  PANEL_SIZE,
  PROMPT_BAR_SIZE,
  placeBeneath,
  placeTopCentre,
  sameFrame,
  union,
} from "./point-geometry.js";
import type { OverlayFrame, PointOverlays } from "./point-overlays.js";
import { createPointSession } from "./point-session.js";
import type { HitOutcome, PickTarget, Refusal } from "./point-target.js";
import { acceptHit } from "./point-target.js";

const MAX_BOTS = 50;
const LIVE_BAR_SIZE = { ...COMPOSER_SIZE, width: 400 };

// Only the active Point and Ask panel can issue a grant. A remote screen request cannot.
let sharing: { target: LiveWindowTarget; grant: string; controller: AbortController } | undefined;

export function liveWindowTarget(grant: string): LiveWindowTarget | undefined {
  if (sharing?.grant === grant) return sharing.target;
}

function stopSharing() {
  sharing?.controller.abort();
  sharing = undefined;
}
const HEX = /^#[0-9a-f]{6}$/i;
const FADE_MS = 300;
const SPARE_MS = 1_000;
const MAX_TYPED = 200;

type PanelWindow = Pick<
  BrowserWindow,
  "getBounds" | "setBounds" | "getTitle" | "show" | "hide" | "focus" | "destroy" | "isDestroyed"
>;

export type PointHost = {
  platform: NodeJS.Platform;
  wayland: boolean;
  ownPids: ReadonlySet<number>;
  permissions: ScreenPermissionApi;
  placer: LinuxPlacer | null;
  overlays: Omit<PointOverlays, "displayOf">;
  displays(): PointDisplay[];
  displayNear(rect: Rect): PointDisplay;
  ownFrames(): Rect[];
  pointer(): Point;
  locked(): boolean;
  confirmLive(
    app: string,
    standalone: boolean,
    owner: string,
    consent?: LiveConsent,
  ): Promise<boolean | "handsFree">;
  enabled(): boolean;
  targetUrl(): string | null;
  backend(): PointBackend;
  panel(): PanelWindow | null;
  takePanel(): PanelWindow | null;
  panelFor(url: string, spare: boolean): PanelWindow;
  panelUrl(win: PanelWindow): string | undefined;
  send(state: RakazoDesktopPointAskState): void;
  shoot(display: PointDisplay, size: ShotSize, signal: AbortSignal): Promise<Shot[]>;
  icon(file: string): Promise<string | undefined>;
  bot(value: unknown): { id: string; name: string } | undefined;
  reducedMotion(): boolean;
  savedPanel(): Point | undefined;
  savePanel(at: Point): void;
};

function refusalMessage(reason: Refusal, platform: NodeJS.Platform): string | null {
  switch (reason) {
    case "own":
      return t("Point and Ask works in other apps. Move Rakazo out of the way.");
    case "protected":
      return t("Password fields can't be picked.");
    case "private":
      return t("This window is private, so it can't be picked.");
    case "secret":
      return t("This looks like a password or key, so it can't be picked.");
    case "ambiguous":
      return t("Can't tell which window is on top here.");
    case "uncertain":
    case "locked":
      return t("Can't read this part of the screen.");
    case "denied":
      return platform === "darwin"
        ? t("To pick, allow Rakazo in System Settings > Privacy & Security > Accessibility.")
        : t("Turn on accessibility support to pick.");
    case "unsupported":
      return t("Picking isn't available on this desktop. Press Enter to ask without picking.");
  }
}

export function createPointController(host: PointHost) {
  const { platform, wayland, permissions, placer, overlays, ownPids } = host;
  let placedPanel: Rect | null = null;
  let placedCard: Rect | null = null;
  let showSelection = false;
  let heldAt: Point | null = null;
  let backend: PointBackend | null = null;
  let sessionWindow: PanelWindow | null = null;
  let session: ReturnType<typeof createPointSession> | null = null;
  let sessionId = 0;
  let liveLaunch = false;
  let confirming = false;
  let shareRequest = 0;
  let activeApp = "";
  let guide: { rect: Rect; app: string; label: string } | undefined;
  let guideTimer: NodeJS.Timeout | undefined;
  let lookup: AbortController | undefined;
  let hover: HitOutcome | null = null;
  let picks: readonly PickTarget[] = [];
  let capture: AbortController | null = null;
  let typed = "";
  let composeNext = false;
  let owner: string | null = null;
  let phase: RakazoDesktopPointAskState["phase"] | null = null;
  let notice: string | null = null;
  let firstUseHint = false;
  let noticeTimer: NodeJS.Timeout | undefined;
  let bots: RakazoDesktopPointBot[] = [];
  let destinations = new Map<string, string>();
  let botId: string | null = null;
  let composerAbove = false;
  let anchor: { rect: Rect; display: PointDisplay } | null = null;
  let resumed: Rect | null = null;
  let pointerAt: Point | null = null;
  let layout = "";
  let lastDisplayId: number | null = null;
  let lastSnap: string | null = null;
  let askedForScreen = false;
  const icons = new Map<string, string | undefined>();

  function render() {
    const found = bots.find((candidate) => candidate.id === botId);
    const bot = !liveLaunch && found ? { name: found.name, color: found.color } : null;
    const picking = phase === "picking";
    const at = picking ? pointerAt : guide || !showSelection ? null : heldAt;
    overlays.render((display): OverlayFrame => {
      const local = (rect: Rect) => {
        const clipped = clipTo(rect, display.bounds);
        return clipped ? globalToOverlay(display, clipped) : null;
      };
      const clipGuide = (mark: NonNullable<typeof guide>) => {
        const rect = local(mark.rect);
        return rect ? [{ ...mark, rect }] : [];
      };
      const described = (target: PickTarget) => {
        const rect = local(target.rect);
        const icon = iconFor(target);
        return rect
          ? { rect, app: target.source.app, label: target.source.label, ...(icon ? { icon } : {}) }
          : null;
      };
      let shown: OverlayFrame["hover"] = null;
      if (picking && hover?.kind === "target") {
        const target = described(hover.target);
        if (target) shown = { kind: "target", ...target };
      } else if (picking && hover?.kind === "refused") {
        const message = refusalMessage(hover.reason, platform);
        const rect = hover.rect ? local(hover.rect) : null;
        if (message && message !== notice && (rect || display.id === lastDisplayId))
          shown = { kind: "refused", message, ...(rect ? { rect } : {}) };
      }
      return {
        bot: picking || !bot ? bot : { ...bot, name: "" },
        hover: shown,
        picks: guide
          ? clipGuide(guide)
          : picking || showSelection
            ? picks.flatMap((pick) => described(pick) ?? [])
            : [],
        below: !picking && !resumed && composerAbove,
        notice: picking && display.id === lastDisplayId ? notice : null,
        cursor:
          at && contains(display.bounds, at)
            ? { x: at.x - display.bounds.x, y: at.y - display.bounds.y }
            : null,
        held: !picking,
      };
    });
  }

  function showNotice(message: string | null, forMs?: number) {
    clearTimeout(noticeTimer);
    firstUseHint = false;
    notice = message;
    render();
    if (message && forMs) noticeTimer = setTimeout(() => showNotice(null), forMs);
  }

  function iconFor(target: PickTarget): string | undefined {
    const file = target.iconPath;
    if (!file || (platform === "win32" && !/^[a-z]:[\\/]/i.test(file))) return undefined;
    if (icons.has(file)) return icons.get(file);
    icons.set(file, undefined);
    void bestEffort(
      "point.icon",
      host.icon(file).then((image) => {
        if (phase === null) return;
        if (icons.size > 64) icons.clear();
        icons.set(file, image);
        render();
        sendState();
      }),
    );
    return undefined;
  }

  function state(): RakazoDesktopPointAskState | null {
    if (phase === null) return null;
    return {
      session: sessionId,
      ...(liveLaunch ? { startLive: true } : {}),
      phase: resumed ? "panel" : phase,
      botId: liveLaunch ? null : botId,
      ...(typed ? { typed } : {}),
      sources:
        phase !== "picking" && owner && (liveLaunch || botId)
          ? picks.map(
              (pick): RakazoDesktopPointSource => ({
                key: pick.key,
                source: pick.source,
                icon: iconFor(pick),
                ...(pick.crop ? { crop: pick.crop } : {}),
              }),
            )
          : [],
    };
  }

  function sendState() {
    const current = state();
    if (current) host.send(current);
  }

  function onHover(outcome: HitOutcome | null) {
    hover = outcome;
    const snap = outcome?.kind === "target" ? JSON.stringify(outcome.target.rect) : null;
    if (snap && notice && !firstUseHint) showNotice(null);
    if (snap && snap !== lastSnap) backend?.haptic?.();
    lastSnap = snap;
    render();
  }

  function placeWindow(win: PanelWindow, card: Rect, focus: boolean) {
    const rect = frameOf(card);
    placedCard = card;
    win.setBounds(rect);
    if (placer)
      void bestEffort(
        "point.window.place",
        placer.place(
          win.getTitle(),
          { kind: "floating", rect, display: host.displayNear(card).bounds, focus },
          focus ? placer.cursor() : Promise.resolve(null),
        ),
      );
  }

  function reconcile() {
    if (phase !== null) return;
    if (!host.enabled()) {
      forget();
      overlays.dispose();
      host.takePanel()?.destroy();
      return host.backend().stop();
    }
    overlays.prepare(host.displays());
    host.backend().warm?.();
    setTimeout(() => {
      const url = host.targetUrl();
      if (phase === null && host.enabled() && !host.panel() && url) host.panelFor(url, true);
    }, SPARE_MS);
  }

  function forget() {
    owner = null;
    destinations.clear();
    bots = [];
    botId = null;
  }

  function compose() {
    composeNext = capture !== null || session?.clicked === true;
    if (!composeNext) session?.compose();
  }

  function settled() {
    if (composeNext) compose();
  }

  function activate(firstUse = false, launch?: "pointer" | "pick") {
    const pending = startPicking(firstUse, launch);
    const id = sessionId;
    void bestEffort(
      "point.start",
      pending.catch((error: unknown) => {
        if (id === sessionId) close("cancelled");
        throw error;
      }),
    );
    return pending;
  }

  async function startPicking(firstUse: boolean, launch?: "pointer" | "pick") {
    if (host.locked()) return;
    if (phase === "picking") return resumed ? session?.compose() : close("cancelled");
    const url = host.targetUrl();
    if (!url) return;
    const panel = host.panel();
    const again = !launch && phase === "panel" && panel !== null;
    if (phase && !again) close("closed");
    if (platform === "darwin" && !permissions.isTrustedAccessibilityClient(false)) {
      if (again) close("closed");
      permissions.isTrustedAccessibilityClient(true);
      return;
    }
    if (again) endSession();
    const id = ++sessionId;
    liveLaunch = !!launch;
    phase = "picking";
    resumed = again ? cardNow(panel.getBounds(), placedCard, wayland) : null;
    const kept = again ? backend : null;
    backend = kept ?? host.backend();
    if (again) panel.hide();
    const [, , , at] = await Promise.all([
      kept ? null : backend.remember?.(),
      again ? null : bestEffort("point.focus", placer?.remember()),
      bestEffort("point.prepare", placer?.prepare()),
      wayland ? bestEffort("point.cursor", placer?.pointer(host.displays())) : null,
    ]);
    if (id !== sessionId) return;
    if (url !== host.targetUrl()) return close("cancelled");
    const live = <Args extends unknown[]>(run: (...args: Args) => void) => {
      return (...args: Args) => {
        if (id === sessionId) run(...args);
      };
    };
    session = createPointSession({
      hitTest: async (point, signal) => {
        if (!backend) return { kind: "refused", reason: "uncertain" };
        const raw =
          launch === "pointer" && backend.focusedApp
            ? await backend.focusedApp(signal)
            : await backend.hit(point, signal);
        return acceptHit(raw, { ownPids, newKey: randomUUID, point, appOnly: !!launch });
      },
      timeoutMs: platform === "win32" ? 3000 : platform === "linux" ? 1200 : 500,
      events: {
        hover: live((outcome) => {
          if (launch !== "pointer") onHover(outcome);
          else if (outcome && outcome.kind !== "target") {
            // Start listening without reading Rakazo or guessing which window is underneath.
            if (outcome.kind === "none" || outcome.reason === "own") return session?.compose();
            showNotice(refusalMessage(outcome.reason, platform));
            noticeTimer = setTimeout(
              live(() => close("closed")),
              2500,
            );
          }
        }),
        picks: live((next) => {
          if (firstUseHint) showNotice(null);
          picks = next;
          render();
          sendState();
        }),
        compose: live(openComposer),
        capture: live((target, add, point) => {
          const display = displayAt(host.displays(), point);
          const rect = display && clipTo(target.rect, display.bounds);
          if (rect) void captureRegion(display, rect, add, target);
        }),
      },
    });
    const all = host.displays();
    layout = displayLayout(all);
    pointerAt = wayland ? (at ?? null) : host.pointer();
    lastDisplayId = displayAt(all, pointerAt ?? cursor())?.id ?? all[0]?.id ?? null;
    if (!again) sessionWindow = host.panelFor(url, false);
    // A Live shortcut performs one hit test. It must never own the mouse or keyboard,
    // even while the helper is loading or when it cannot read the target.
    if (launch === "pointer") {
      const at = pointerAt;
      pointerAt = null;
      if (!at) return close("closed");
      overlays.open(all, null, true);
      sendState();
      await session.pointer(at, false);
      return;
    }
    overlays.open(all, lastDisplayId);
    sendState();
    const unavailable =
      backend?.available === false ? refusalMessage("unsupported", platform) : null;
    if (pointerAt) void session.pointer(pointerAt);
    if (!unavailable && launch) {
      firstUseHint = true;
      return showNotice(t("Click the app you want to control by voice."));
    }
    if (!unavailable && firstUse) {
      showNotice(t("Click something to ask about it, or drag to select an area."), 5000);
      firstUseHint = true;
    } else showNotice(unavailable);
  }

  function cursor() {
    if (!wayland) return host.pointer();
    const all = host.displays();
    const { bounds } = all.find((display) => display.id === lastDisplayId) ?? all[0]!;
    return {
      x: bounds.x + Math.floor(bounds.width / 2),
      y: bounds.y + Math.floor(bounds.height / 2),
    };
  }

  function anchorDisplay(): PointDisplay | null {
    const all = host.displays();
    const last = picks.at(-1)?.rect;
    if (!last) return displayAt(all, cursor());
    const center = { x: last.x + last.width / 2, y: last.y + last.height / 2 };
    return displayAt(all, center) ?? all.find((display) => display.id === lastDisplayId) ?? null;
  }

  function openComposer() {
    phase = resumed ? "panel" : "composing";
    hover = null;
    showSelection = !liveLaunch;
    heldAt = picks.length && !liveLaunch ? pointerAt : null;
    pointerAt = null;
    if (!picks.length && !liveLaunch) overlays.close();
    const win = host.panel();
    const display = anchorDisplay();
    if (!win || !display || host.targetUrl() !== host.panelUrl(win)) return close("cancelled");
    let card = resumed;
    if (!card) {
      const area = cardOf(display.workArea);
      const picked = liveLaunch
        ? null
        : union(picks.flatMap((pick) => clipTo(pick.rect, display.bounds) ?? []));
      anchor = picked ? { rect: picked, display } : null;
      const size = liveLaunch ? LIVE_BAR_SIZE : picked ? COMPOSER_SIZE : PROMPT_BAR_SIZE;
      const at = picked ? placeBeneath(picked, size, area) : placeTopCentre(size, area);
      composerAbove = picked !== null && at.y < picked.y + picked.height;
      card = { ...at, ...size };
      win.setBounds(frameOf(card));
    }
    if (picks.length || liveLaunch) {
      overlays.hold();
      render();
    }
    sendState();
    win.show();
    win.focus();
    placeWindow(win, card, true);
  }

  function clearGuide() {
    lookup?.abort();
    lookup = undefined;
    clearTimeout(guideTimer);
    guide = undefined;
  }

  async function highlight(id: unknown, label: unknown, window?: unknown) {
    if (
      id !== sessionId ||
      phase !== "composing" ||
      !sharing ||
      typeof label !== "string" ||
      label.length > 160 ||
      !backend?.highlight
    )
      return;
    clearGuide();
    render();
    if (
      !label ||
      typeof window !== "string" ||
      (!window && platform !== "win32") ||
      window.length > 4096
    )
      return;
    const pid = sharing.target.pid;
    if (!Number.isSafeInteger(pid) || pid <= 0 || ownPids.has(pid)) return;
    if (host.locked()) return;
    lookup = new AbortController();
    const signal = AbortSignal.any([lookup.signal, sharing.target.signal, deadlineSignal(1500)]);
    const rect = await bestEffort("point.highlight", backend.highlight(pid, label, signal, window));
    if (
      !rect ||
      signal.aborted ||
      host.locked() ||
      phase !== "composing" ||
      sharing?.target.pid !== pid
    )
      return;
    guide = { rect, app: activeApp, label };
    render();
    guideTimer = setTimeout(() => {
      clearGuide();
      render();
    }, 3000);
  }

  function endSession() {
    stopSharing();
    clearGuide();
    capture?.abort();
    capture = null;
    liveLaunch = false;
    typed = "";
    composeNext = false;
    lastSnap = null;
    pointerAt = null;
    const ending = session;
    session = null;
    ending?.end();
    hover = null;
    picks = [];
    clearTimeout(noticeTimer);
    notice = null;
  }

  function close(reason: "cancelled" | "closed" | "suspended" | "locked", fade = false) {
    if (phase === null && reason !== "closed") return;
    const was = phase;
    sessionId++;
    phase = null;
    resumed = null;
    placedCard = null;
    endSession();
    forget();
    anchor = null;
    heldAt = null;
    icons.clear();
    getLogger().info("point ask closed", { reason });
    const win = host.takePanel();
    sessionWindow = null;
    if (was === "panel" && win) rememberPanel(cardOf(win.getBounds()));
    overlays.close();
    if (was === "panel" && fade && win)
      setTimeout(() => {
        if (!win.isDestroyed()) win.destroy();
      }, FADE_MS);
    else win?.destroy();
    const ending = backend;
    backend = null;
    if (reason !== "cancelled" || !was) return was ? reconcile() : undefined;
    const back = [ending?.restore?.(), placer?.restore()].map((focus) =>
      bestEffort("point.focus", focus),
    );
    void Promise.all(back).then(reconcile);
  }

  function invalidate(fade = false) {
    if (phase !== null) return close("cancelled", fade);
    forget();
    host.takePanel()?.destroy();
    reconcile();
  }

  function sent(id: unknown) {
    if (id !== sessionId || (phase !== "composing" && phase !== "panel")) return;
    endSession();
    if (!backend?.restore) backend = null;
    if (wayland) overlays.close();
    else render();
    if (phase === "panel") return sendState();
    phase = "panel";
    const win = host.panel();
    if (!win) return;
    const fit = anchor
      ? placeBeneath(anchor.rect, PANEL_SIZE, cardOf(anchor.display.workArea))
      : placeTopCentre(
          PANEL_SIZE,
          cardOf(host.displayNear(cardNow(win.getBounds(), placedCard, wayland)).workArea),
        );
    const bounds = savedPanel() ?? { ...fit, ...PANEL_SIZE };
    placedPanel = bounds;
    if (platform === "darwin") win.setBounds(frameOf(bounds), !host.reducedMotion());
    else placeWindow(win, bounds, true);
    sendState();
  }

  function savedPanel(): Rect | null {
    const saved = host.savedPanel();
    if (!saved || wayland) return null;
    const rect = { ...saved, ...PANEL_SIZE };
    const fits = clipTo(rect, host.displayNear(rect).workArea);
    return fits?.width === rect.width && fits.height === rect.height ? rect : null;
  }

  function rememberPanel(card: Rect) {
    const placed = placedPanel;
    placedPanel = null;
    if (!placed || wayland || (card.x === placed.x && card.y === placed.y)) return;
    host.savePanel({ x: card.x, y: card.y });
  }

  async function captureRegion(
    display: PointDisplay,
    rect: Rect,
    add: boolean,
    target?: PickTarget,
  ) {
    if (!session || phase !== "picking" || !backend || capture) return;
    if (platform === "darwin" && !permissions.isTrustedAccessibilityClient(false)) {
      showNotice(refusalMessage("denied", platform));
      return;
    }
    const screenAccess = () =>
      platform === "darwin" ? permissions.getMediaAccessStatus("screen") : "granted";
    if (!askedForScreen && screenAccess() !== "granted") {
      askedForScreen = true;
      void bestEffort("point.screen", permissions.requestScreenCapture());
    }
    const id = sessionId;
    const controller = new AbortController();
    capture = controller;
    session.clear();
    const result = await capturePointRegion({
      signal: controller.signal,
      backend,
      display,
      rect,
      ownPids,
      windowKey: target?.windowKey,
      own: host.ownFrames,
      async hidden(shoot) {
        const restore = overlays.hide();
        await abortableDelay(60);
        try {
          return await shoot();
        } finally {
          if (id === sessionId) restore();
        }
      },
      capture: (size) => host.shoot(display, size, controller.signal),
      screenAccess,
    });
    if (capture !== controller) return;
    capture = null;
    if (id !== sessionId || !session || phase !== "picking") return;
    if (!result.ok) {
      showNotice(
        result.reason === "screen"
          ? t(
              "To pick a region, allow Rakazo in System Settings > Privacy & Security > Screen Recording.",
            )
          : refusalMessage(result.reason, platform),
        4_000,
      );
      return settled();
    }
    const app = result.app ?? t("Screen");
    session.pickRegion(
      target && !result.mixed
        ? { ...target, rect, crop: result.crop }
        : {
            key: randomUUID(),
            rect,
            windowKey: `region:${rect.x},${rect.y}`,
            source: {
              app,
              role: "region",
              label: result.app ? t("Region of {app}", { app }) : t("Screen region"),
            },
            crop: result.crop,
          },
      add,
    );
    settled();
  }

  function cycleBot(step: 1 | -1) {
    if (!bots.length) return;
    const index = bots.findIndex((bot) => bot.id === botId);
    botId = bots[(index + step + bots.length) % bots.length]!.id;
    render();
    sendState();
  }

  return {
    activate,
    highlight,
    close,
    invalidate,
    reconcile,
    render,
    state,
    sendState,
    sent,
    async shareWindow(id: unknown, enabled: unknown, consent?: LiveConsent) {
      if (id !== sessionId || (platform !== "darwin" && platform !== "win32")) return;
      const request = ++shareRequest;
      stopSharing();
      if (enabled === false || guide || lookup) {
        if (enabled === false && !liveLaunch && heldAt) showSelection = true;
        clearGuide();
        render();
      }
      if (
        confirming ||
        enabled !== true ||
        phase !== "composing" ||
        (picks.length !== 1 && !(liveLaunch && picks.length === 0)) ||
        host.locked()
      )
        return;
      const pick = picks[0];
      // An empty app id can only authorize a switch. The screen driver rejects it.
      const pid = pick ? Number(pick.windowKey.split(":")[0]) : 0;
      if (pick && (!Number.isSafeInteger(pid) || pid <= 0 || ownPids.has(pid))) return;
      if (!owner) return;
      confirming = true;
      let handsFree = false;
      try {
        const permission = await host.confirmLive(
          pick?.source.app ?? "",
          liveLaunch,
          owner,
          consent,
        );
        if (!permission) return;
        handsFree = permission === "handsFree";
      } finally {
        confirming = false;
      }
      if (
        request !== shareRequest ||
        id !== sessionId ||
        phase !== "composing" ||
        picks.length !== (pick ? 1 : 0) ||
        picks[0] !== pick ||
        host.locked() ||
        !sessionWindow ||
        sessionWindow !== host.panel() ||
        sessionWindow.isDestroyed()
      )
        return;
      const display = anchorDisplay();
      if (!display) return;
      const size = { ...LIVE_BAR_SIZE, height: cardOf(sessionWindow.getBounds()).height };
      composerAbove = false;
      showSelection = false;
      render();
      placeWindow(
        sessionWindow,
        { ...size, ...placeTopCentre(size, cardOf(display.workArea)) },
        false,
      );
      const controller = new AbortController();
      activeApp = pick?.source.app ?? "";
      let currentWindow = new AbortController();
      const target: LiveWindowTarget = {
        appId: pick?.windowKey.split(":")[1] ?? "",
        pid,
        signal: AbortSignal.any([controller.signal, currentWindow.signal]),
        application: backend?.application,
        fill: backend?.fill,
      };
      if (liveLaunch) {
        target.session = async (signal, switchTo, botName) => {
          if (host.locked() || controller.signal.aborted || signal.aborted) return;
          if (switchTo) {
            const previous = currentWindow;
            const next = await backend?.switchApp?.(
              switchTo,
              AbortSignal.any([signal, target.signal]),
              botName,
            );
            if (
              !next ||
              ownPids.has(next.pid) ||
              signal.aborted ||
              controller.signal.aborted ||
              previous !== currentWindow ||
              host.locked()
            )
              return;
            previous.abort();
            clearGuide();
            render();
            currentWindow = new AbortController();
            target.signal = AbortSignal.any([controller.signal, currentWindow.signal]);
            target.pid = next.pid;
            target.appId = next.appId;
            activeApp = next.name;
          }
          return { app: target.appId, name: activeApp, ...(handsFree ? { handsFree: true } : {}) };
        };
      }
      sharing = { target, grant: randomUUID(), controller };
      return sharing.grant;
    },
    liveAlternate() {
      const identifier = picks[0]?.windowKey.split(":")[1];
      if (!identifier) return;
      return platform === "win32" ? `${identifier}.exe` : undefined;
    },
    liveApp() {
      return picks[0]?.windowKey.split(":")[1];
    },
    get phase() {
      return phase;
    },
    panelBlurred(win: PanelWindow) {
      if (sessionWindow !== win || (phase !== "composing" && phase !== "panel")) return;
      if (phase === "composing" && !liveLaunch && owner && !bots.length) return close("closed");
      clearGuide();
      showSelection = false;
      heldAt = null;
      render();
    },
    panelClosed(win: PanelWindow) {
      if (sessionWindow === win) close("closed");
      else if (phase === null) forget();
    },
    pointer(display: PointDisplay | null, x: unknown, y: unknown, add: unknown) {
      if (phase !== "picking" || capture || !session || !display) return;
      if (typeof x !== "number" || typeof y !== "number") return;
      const point = overlayToGlobal(display, { x, y });
      if (!point) return;
      pointerAt = point;
      if (lastDisplayId !== display.id) {
        lastDisplayId = display.id;
        overlays.focusOn(display.id);
        render();
      }
      void session
        .pointer(point, typeof add === "boolean" ? !liveLaunch && add : undefined)
        ?.then(settled);
    },
    region(display: PointDisplay | null, values: unknown[]) {
      const [x, y, width, height, add] = values;
      if (liveLaunch || !display || ![x, y, width, height].every(Number.isFinite)) return;
      const start = overlayToGlobal(display, { x: x as number, y: y as number });
      const rect =
        start &&
        clipTo({ ...start, width: width as number, height: height as number }, display.bounds);
      if (!rect || rect.width < MIN_REGION || rect.height < MIN_REGION) return;
      return captureRegion(display, rect, add === true);
    },
    key(key: unknown, text: unknown) {
      if (!phase) return;
      if (key === "Escape") return close("cancelled");
      if (liveLaunch) return;
      if (key === "Type") {
        const one = typeof text === "string" && [...text].length === 1 && !/\p{C}/u.test(text);
        if (!one || typed.length >= MAX_TYPED) return;
        if (phase === "picking" && session) {
          typed += text;
          compose();
        } else if (phase === "composing" || (phase === "panel" && typed)) {
          typed += text;
          sendState();
        }
        return;
      }
      if (!session || phase !== "picking") return;
      if (key === "Enter") compose();
      if (resumed || capture) return;
      if (key === "Tab") cycleBot(1);
      if (key === "ShiftTab") cycleBot(-1);
    },
    setBots(list: unknown, current: unknown, scope: unknown) {
      if (!Array.isArray(list) || typeof scope !== "string" || !scope || scope.length > 512) return;
      if (owner && owner !== scope) return invalidate();
      owner = scope;
      const next = new Map<string, string>();
      for (const bot of list)
        if (typeof bot?.destination === "string") next.set(bot.id, bot.destination);
      if (phase !== null && botId && !liveLaunch && destinations.get(botId) !== next.get(botId))
        return invalidate();
      destinations = next;
      const wanted =
        typeof current === "string" && (!botId || phase !== "picking") ? current : botId;
      const chosen = list.findIndex((bot) => bot?.id === wanted);
      const shown = chosen < MAX_BOTS ? list : [list[chosen], ...list];
      bots = shown.slice(0, MAX_BOTS).flatMap((bot): RakazoDesktopPointBot[] => {
        const identity = host.bot(bot);
        if (!identity) return [];
        const { color } = bot;
        return [{ ...identity, color: typeof color === "string" && HEX.test(color) ? color : "" }];
      });
      if (liveLaunch) {
        sendState();
        return;
      }
      if (wanted && bots.some((bot) => bot.id === wanted)) botId = wanted;
      else if (botId && !bots.some((bot) => bot.id === botId)) return invalidate();
      else botId ??= bots[0]?.id ?? null;
      render();
      sendState();
    },
    layout(height: unknown) {
      const win = host.panel();
      if (!win || typeof height !== "number" || !Number.isFinite(height)) return;
      if (phase !== "composing") return;
      const current = cardNow(win.getBounds(), placedCard, wayland);
      const area = inside(cardOf(host.displayNear(current).workArea));
      const next = composerBounds(current, height, composerAbove, area);
      if (!sameFrame(next, current, 0)) placeWindow(win, next, false);
    },
    knows(id: unknown): id is string {
      return typeof id === "string" && bots.some((bot) => bot.id === id);
    },
    displaysChanged() {
      if (phase !== "picking" && phase !== "composing") return reconcile();
      if (displayLayout(host.displays()) !== layout) close("cancelled");
    },
  };
}
