import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import type { LiveScreenTarget, ScreenApproval } from "@rakazo/contracts/voice-live";
import type { ActionApprovalRule } from "@rakazo/core";
import {
  ClientError,
  deadlineSignal,
  newClientId,
  requestDeadline,
  resolveActionApprovalForTools,
  withAbort,
} from "@rakazo/core";
import { looksLikeCredential } from "@rakazo/core/credentials";
import type { PrismaClient } from "@rakazo/db";
import {
  accountPreferencesChangesScope,
  listApprovalRules,
  runAsTenant,
  spaceChangesTopic,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { z } from "zod";
import type { HostComputerRequest } from "../computers/host/host-computer-protocol.js";
import {
  hasScreenControl,
  USER_COMPUTER_SCREEN_TOOLS,
  userComputerAppName,
} from "../computers/host/user-computer-tools.js";
import type { UserDeviceGateway } from "../computers/host/user-device-protocol.js";
import type {
  HostScreenActResult,
  HostScreenObservation,
  ScreenDestination,
} from "../computers/screens/host-screen.js";
import {
  EXPIRED_LIVE_GRANT_MESSAGE,
  HOST_SCREEN_MAX_TREE_CHARS,
  hostScreenMethods,
  LIVE_SCREEN_ACTION_MS,
  LIVE_SCREEN_READ_MS,
  PRIVATE_WINDOW_MESSAGE,
  SENSITIVE_WINDOW_MESSAGE,
  STALE_WINDOW_MESSAGE,
  screenDestination,
} from "../computers/screens/host-screen.js";
import {
  DISCONNECTED_MESSAGE,
  UserDeviceOfflineError,
} from "../devices/transport/desktop-forwarding.js";
import { lastDeviceValue, screenApprovalId } from "../runs/tools/run-tools-user-computer.js";
import { SCREEN_REPLIES } from "./live-voice.prompt.js";

const WINDOW_TIMEOUT_MESSAGE = "Live window request timed out.";

// The desktop transport serializes errors. Only restore known user-facing refusals.
function refusal(error: unknown) {
  if (error instanceof ClientError) return error;
  const message = error instanceof Error ? error.message : error;
  switch (message) {
    case PRIVATE_WINDOW_MESSAGE:
    case SENSITIVE_WINDOW_MESSAGE:
    case EXPIRED_LIVE_GRANT_MESSAGE:
      return new ClientError("FORBIDDEN", message);
    case STALE_WINDOW_MESSAGE:
      return new ClientError("CONFLICT", message);
  }
}

// Device diagnostics may include private window text. Only log known categories.
function failureReason(error: unknown) {
  if (error instanceof UserDeviceOfflineError) return "offline";
  switch (error instanceof Error ? error.message : error) {
    case DISCONNECTED_MESSAGE:
      return "disconnected";
    case WINDOW_TIMEOUT_MESSAGE:
      return "timeout";
    default:
      return "unknown";
  }
}

export class LiveScreenDenied extends ClientError {
  constructor(standalone = false) {
    super(
      "FORBIDDEN",
      standalone
        ? "Live control is unavailable on this computer."
        : "Allow this app in a bot chat before using live control.",
    );
  }
}

// Only a complete caller request can take this path. Screen text never selects a destination.
export function liveDestination(text: string): ScreenDestination | undefined {
  const command = text.trim().replace(/[.!?]+$/, "");
  if (looksLikeCredential(command)) return;
  const maps = command.match(
    /^(?:(?:open|go to|show) google maps(?: (?:in|and) (?:google )?chrome)?|open (?:google )?chrome,? (?:and |then )?(?:open|go to) google maps)(?: from (.+?) to (.+))?$/i,
  );
  if (maps) {
    return screenDestination.safeParse({
      kind: "googleMaps",
      route: maps[1] ? { origin: maps[1], destination: maps[2] } : undefined,
    }).data;
  }
  const name = command.match(
    /^(?:open|switch to|go to) ([\p{L}\p{N}][\p{L}\p{N} -]{0,79})$/iu,
  )?.[1];
  if (!name || /\b(?:and|then|in|with|from|to)\b/i.test(name)) return;
  if (/^chrome$/i.test(name)) return "Google Chrome";
  return name;
}

function controlRows(tree: string) {
  return tree.split("\n").flatMap((line) => {
    const row = line.match(/^\s*- \[(\d+)\] (\S+)(.*)$/);
    if (!row) return [];
    const [, number, role, rest] = row;
    // Editable values are user content. Only the description after the value names the field.
    const field = /^(AXComboBox|AXTextField|AXSearchField|AXCheckBox)$/.test(role!);
    const raw = rest?.trimStart();
    const quoted = field ? raw?.replace(/^=\s*"(?:[^"\\]|\\.)*"\s+/, "") : raw;
    let label: string | undefined;
    // macOS exposes some controls by accessibility description instead of title.
    if ((role === "AXButton" || field) && quoted?.startsWith("(")) {
      label = quoted.match(/^\(([^()[\]]+)\)(?=\s*\[|$)/)?.[1];
    } else if (quoted?.startsWith('"')) {
      const literal = quoted.match(/^"(?:[^"\\]|\\.)*"(?=\s|$)/)?.[0];
      if (!literal) return [];
      try {
        label = JSON.parse(literal) as string;
      } catch {
        return [];
      }
    }
    return [{ element: Number(number), role: role!.replace(/^AX/, ""), label }];
  });
}

const liveView = z.object({
  tree: z.string().max(HOST_SCREEN_MAX_TREE_CHARS),
  snapshot: z.string().min(1).max(512),
  treeComplete: z.boolean().optional(),
  canWatch: z.boolean().optional(),
  canPressKey: z.boolean().optional(),
  guideWindow: z.string().max(4096).optional(),
});

const element = z.number().int().min(0).max(100_000);
const observe = z.strictObject({
  kind: z.literal("observe"),
  query: hostScreenMethods.screenObserve.query,
});
const command = z.discriminatedUnion("kind", [
  observe,
  z.strictObject({ kind: z.literal("click"), element, label: z.string().max(160).optional() }),
  z.strictObject({ kind: z.literal("set"), element, value: z.string().max(4_000) }),
  z.strictObject({
    kind: z.literal("scroll"),
    element,
    direction: z.enum(["up", "down", "left", "right"]),
  }),
]);

export async function liveScreenApprovalId(
  prisma: PrismaClient,
  devices: UserDeviceGateway,
  actor: Actor,
  botId: string | undefined,
  target: LiveScreenTarget,
  approvalId?: string,
) {
  const { app, deviceId } = target;
  if ((!app && botId !== undefined) || app.length > 200 || !deviceId || deviceId.length > 64)
    return;
  const [bot, device, pairedSince, rules] = await Promise.all([
    botId === undefined
      ? undefined
      : prisma.bot.findFirst({
          where: {
            id: botId,
            userId: actor.userId,
            spaceId: actor.spaceId,
            conversationMode: "private",
          },
          select: { id: true },
        }),
    devices.connected(actor.userId, deviceId),
    devices.pairedSince(actor.userId, deviceId),
    listApprovalRules(prisma, actor),
  ]);
  if (
    (botId !== undefined && !bot) ||
    !device ||
    device.deviceId !== deviceId ||
    !hasScreenControl(device.platform) ||
    !pairedSince
  )
    return;
  const resolved = resolveActionApprovalForTools({
    tools: [...USER_COMPUTER_SCREEN_TOOLS].map((name) => ({ name })),
    rules: rules as ActionApprovalRule[],
  });
  if (resolved.decision === "deny") return;
  // Standalone permission comes from the live desktop session, checked before opening audio.
  if (botId === undefined) return target.liveGrant;
  if (device.platform === "darwin")
    return screenApprovalId(
      prisma,
      actor,
      pairedSince,
      { bundleId: app },
      { deviceId, approvalId },
    );
  if (userComputerAppName(app) !== app) return;
  return screenApprovalId(prisma, actor, pairedSince, app.toLowerCase(), { deviceId, approvalId });
}

/** Each turn has one consumable view. Speech and app changes invalidate old targets. */
export function liveScreenSession(input: {
  devices: UserDeviceGateway;
  actor: Actor;
  botId: string;
  target: LiveScreenTarget;
  signal: AbortSignal;
  authorize: () => Promise<boolean>;
  image?: (jpeg: string) => void;
  context: (text: string) => void;
  highlight: (label: string, window?: string) => void;
  onApp?: (name: string) => void;
  onDirect?: () => void;
  onResult?: (message: string) => void;
  approval: (request?: ScreenApproval) => void;
  refused: (error: ClientError) => void;
}) {
  const {
    devices,
    actor,
    botId,
    target: { deviceId },
  } = input;
  let app = input.target.app;
  let selection = input.target.selection;
  let current: AbortController | undefined;
  let view: z.infer<typeof liveView> | undefined;
  let revision = 0;
  let busy = false;
  let pending: Promise<string | undefined> | undefined;
  let reading: AbortController | undefined;
  let draft:
    | {
        turn: number;
        app: string;
        controller: AbortController;
        result: Promise<HostScreenObservation | undefined>;
      }
    | undefined;
  let decision:
    | { id: string; finish: (allow: boolean) => void; matches?: () => boolean }
    | undefined;
  let refreshed = false;
  let requestText = "";
  let watching: AbortController | undefined;

  let direct = false;
  let finalText = "";

  function confirm(
    control: string,
    value: string | undefined,
    turn: AbortSignal,
    matches?: () => boolean,
    switchApp?: boolean,
  ) {
    const id = newClientId();
    const signal = deadlineSignal(30_000, turn);
    return new Promise<boolean>((resolve) => {
      const cancel = () => finish(false);
      function finish(allow: boolean) {
        signal.removeEventListener("abort", cancel);
        decision = undefined;
        input.approval();
        resolve(allow);
      }
      decision = { id, finish, matches };
      signal.addEventListener("abort", cancel, { once: true });
      input.approval({ id, control, value, ...(switchApp ? { switchApp } : {}) });
    });
  }
  let started = 0;
  let acted = false;
  let switched = false;
  let partial = "";
  let previewed = false;

  type Operation = z.infer<typeof command> | "refresh" | { kind: "highlight"; label: string };

  // A partial transcript may change. Only point at a uniquely named control, never act.
  function preview(delta: string) {
    if (previewed || acted || busy || input.signal.aborted || !current) return;
    partial = (partial + delta).slice(-512);
    if (!view || !partial || view.treeComplete !== true) return;
    const words = (text: string) =>
      text
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
    const spoken = ` ${words(partial)} `;
    let match: string | undefined;
    for (const { role, label } of controlRows(view.tree)) {
      if (
        !label ||
        label.length > 160 ||
        !/^(button|link|checkbox|menuitem|textfield|tab)$/i.test(role)
      )
        continue;
      const name = words(label);
      if (name.length < 3 || !spoken.includes(` ${name} `)) continue;
      if (match) return;
      match = label;
    }
    if (match) {
      previewed = true;
      return run(
        { kind: "highlight", label: match },
        AbortSignal.any([current.signal, input.signal]),
      );
    }
  }

  function modelView(observation: z.infer<typeof liveView>) {
    return {
      revision,
      app,
      tree: observation.tree,
      treeComplete: observation.treeComplete === true,
    };
  }

  function describe(raw: HostScreenObservation, signal: AbortSignal, query?: string) {
    const observation = liveView.parse(raw);
    if (query) observation.treeComplete = false;
    // Rich text editors often have no accessible name. Give a lone editor a
    // stable description for the replacement preview, never its contents.
    if (input.onApp && observation.treeComplete) {
      const editor = /^( *- \[\d+\] AXTextArea)(?= |$)/gm;
      if (observation.tree.match(editor)?.length === 1) {
        const named = observation.tree.replace(
          /^( *- \[\d+\] AXTextArea)(?= *(?:=|\[|$))/m,
          '$1 "Text area"',
        );
        if (named.length <= HOST_SCREEN_MAX_TREE_CHARS) observation.tree = named;
      }
    }
    const { tree } = observation;

    // Windows JSON-quotes names and values. Scan escaped separators even in a truncated row.
    const readable = tree.replace(/\\[nrtf]/g, " ").replaceAll('\\"', '"');
    if (
      looksLikeCredential(tree) ||
      (readable !== tree && looksLikeCredential(readable)) ||
      (selection && looksLikeCredential(selection))
    ) {
      throw new ClientError("FORBIDDEN", SENSITIVE_WINDOW_MESSAGE);
    }
    view = observation;
    // Keep a short changed-frame stream warm after each action. Idle sessions
    // stop capturing; a new turn cancels the old stream before observing.
    const remaining = 10_000;
    if (!direct && observation.canWatch && observation.snapshot && input.image) {
      watching = new AbortController();
      const frames = deadlineSignal(remaining, AbortSignal.any([signal, watching.signal]));
      void watch(observation.snapshot, frames, input.image).catch((error: unknown) => {
        if (frames.aborted) return;
        const denied = refusal(error);
        if (denied) input.refused(denied);
        else getLogger().warn("live_screen.watch_failed", { reason: failureReason(error) });
      });
    }
    revision++;
    return { ...modelView(observation), selection };
  }

  async function watch(snapshot: string, signal: AbortSignal, image: (jpeg: string) => void) {
    const frames = devices.request<string>(
      actor.userId,
      { botId, app, method: "screenWatch", snapshot, liveGrant: input.target.liveGrant },
      signal,
      deviceId,
    );
    for await (const frame of frames) {
      if (
        signal.aborted ||
        typeof frame !== "string" ||
        frame.length > 700_000 ||
        !frame.startsWith("/9j/")
      )
        return;
      if (!(await input.authorize())) {
        if (!signal.aborted) input.refused(new LiveScreenDenied(!!input.onApp));
        return;
      }
      if (!signal.aborted) image(frame);
    }
  }

  async function requireAccess(signal: AbortSignal) {
    signal.throwIfAborted();
    if (!(await input.authorize())) throw new LiveScreenDenied(!!input.onApp);
    signal.throwIfAborted();
  }

  async function requestWindow<T>(request: HostComputerRequest, signal: AbortSignal) {
    // An action includes a follow-up read. Never replay it if the desktop fails to respond.
    // A search can need both a locator and a compact snapshot, plus the device round trip.
    // Reopened desktop windows may need time to publish the first accessibility tree.
    const extendedRead = request.method === "screenObserve" && (request.query || input.onApp);
    const deadline = requestDeadline(
      request.method === "screenSession" && request.switchTo
        ? 9_500 // Allow the native eight-second launch deadline plus transport.
        : extendedRead
          ? 2 * LIVE_SCREEN_READ_MS + 1000
          : request.method === "screenAct"
            ? LIVE_SCREEN_ACTION_MS
            : LIVE_SCREEN_READ_MS,
      WINDOW_TIMEOUT_MESSAGE,
      signal,
    );
    try {
      const result = await withAbort(
        lastDeviceValue(devices.request<T>(actor.userId, request, deadline.signal, deviceId)),
        deadline.signal,
      );
      deadline.signal.throwIfAborted();
      return result;
    } finally {
      deadline.dispose();
    }
  }

  async function readWindow(signal: AbortSignal, query?: string) {
    const targetApp = app;
    const readStarted = performance.now();
    const observation = await requestWindow<HostScreenObservation>(
      {
        botId,
        app: targetApp,
        liveGrant: input.target.liveGrant,
        method: "screenObserve",
        ...(query ? { query } : {}),
      },
      signal,
    );
    getLogger().info("live_screen.read", {
      elapsedMs: Math.round(performance.now() - readStarted),
      chars: observation.tree.length,
      complete: observation.treeComplete === true,
      filtered: !!query,
    });
    return observation;
  }

  // While the Mac finalizes speech, prepare one read. Never publish a draft to
  // the model, start a frame stream or perform an action before a real request.
  function prepare(turn: number) {
    if (!app || !input.onApp || input.signal.aborted || draft || busy || pending) return;
    const controller = new AbortController();
    const signal = deadlineSignal(1500, AbortSignal.any([input.signal, controller.signal]));
    const result = bestEffort(
      "live-screen.prepare",
      runAsTenant(actor, async () => {
        await requireAccess(signal);
        return readWindow(signal);
      }),
    );
    draft = { turn, app, controller, result };
    signal.addEventListener(
      "abort",
      () => {
        if (draft?.controller === controller) draft = undefined;
      },
      { once: true },
    );
  }

  async function execute(action: Operation, signal: AbortSignal, turn?: number) {
    if (action === "refresh" || action.kind === "highlight") {
      const cached = view;
      await requireAccess(signal);
      if (!cached || cached !== view) return;
      if (action !== "refresh") {
        input.highlight(action.label, cached.guideWindow);
        return SCREEN_REPLIES.highlight;
      }
      return JSON.stringify({ error: SCREEN_REPLIES.outdated, ...modelView(cached) });
    }
    if (action.kind !== "observe") {
      const result = await performAction(action, signal);
      return result ? JSON.stringify(result) : SCREEN_REPLIES.unavailable;
    }
    watching?.abort();
    view = undefined;
    await requireAccess(signal);
    if (!app) return SCREEN_REPLIES.unavailable;
    const prepared = draft?.turn === turn ? draft : undefined;
    if (prepared) draft = undefined;
    const reusable = prepared && !action.query && prepared.app === app;
    if (prepared && !reusable) prepared.controller.abort();
    const cached = reusable ? await withAbort(prepared.result, signal) : undefined;
    signal.throwIfAborted();
    const observation = cached ?? (await readWindow(signal, action.query));
    if (!observation.snapshot) return SCREEN_REPLIES.unavailable;
    await requireAccess(signal);
    return JSON.stringify(describe(observation, signal, action.query));
  }

  async function performAction(
    action: Exclude<z.infer<typeof command>, { kind: "observe" }> | { kind: "key"; key: string },
    signal: AbortSignal,
  ) {
    const snapshot = view?.snapshot;
    if (!snapshot) return;
    watching?.abort();
    view = undefined;
    await requireAccess(signal);
    const request = { botId, app, liveGrant: input.target.liveGrant };
    const first = !acted;
    if (first) {
      acted = true;
      getLogger().info("live_screen.first_dispatch", {
        elapsedMs: Math.round(performance.now() - started),
      });
    }
    const dispatched = performance.now();
    const result = await requestWindow<HostScreenActResult>(
      { ...request, method: "screenAct", snapshot, actions: [action] },
      signal,
    );
    if (first && result.completed > 0)
      getLogger().info("live_screen.first_result", {
        actionMs: Math.round(performance.now() - dispatched),
        elapsedMs: Math.round(performance.now() - started),
      });
    const denied = refusal(result.error);
    if (denied) throw denied;
    if (result.error)
      getLogger().warn("live_screen.action_error", {
        action: action.kind,
        reason: failureReason(result.error),
        completed: result.completed,
      });
    if (result.observation?.snapshot) await requireAccess(signal);
    return {
      completed: result.completed,
      error: result.error ? SCREEN_REPLIES.unavailable : undefined,
      view: result.observation?.snapshot ? describe(result.observation, signal) : undefined,
    };
  }

  function run(action: Operation, signal: AbortSignal, turn?: number) {
    return runAsTenant(actor, () => execute(action, signal, turn)).catch((error: unknown) => {
      if (signal.aborted) return;
      const denied = refusal(error);
      if (denied?.message === STALE_WINDOW_MESSAGE) return SCREEN_REPLIES.changed;
      if (denied) {
        input.refused(denied);
        return;
      }
      getLogger().warn("live_screen.request_failed", {
        action: action === "refresh" ? action : action.kind,
        reason: failureReason(error),
      });
      return SCREEN_REPLIES.unavailable;
    });
  }

  const activeApp = z.object({ app: z.string().min(1).max(200), name: z.string().min(1).max(256) });
  const waiting = z.object({ app: z.literal(""), name: z.literal("") });
  async function desktopApp(signal: AbortSignal, switchTo?: ScreenDestination) {
    const result = await requestWindow<unknown>(
      { botId, method: "screenSession", liveGrant: input.target.liveGrant, switchTo },
      signal,
    );
    const next = (!switchTo && !app ? waiting : activeApp).safeParse(result).data;
    if (switchTo)
      getLogger().info("live_screen.switch", {
        direct,
        ok: !!next,
        elapsedMs: Math.round(performance.now() - started),
      });
    return next;
  }

  async function checkGrant() {
    if (input.onApp) {
      const active = await desktopApp(input.signal);
      if (!active || active.app !== app)
        throw new ClientError("FORBIDDEN", EXPIRED_LIVE_GRANT_MESSAGE);
      return;
    }
    const valid = await requestWindow<boolean>(
      { botId, app, method: "screenCheck", liveGrant: input.target.liveGrant },
      input.signal,
    );
    if (valid !== true) throw new ClientError("FORBIDDEN", EXPIRED_LIVE_GRANT_MESSAGE);
  }

  async function openAudio(
    realtime: Pick<RealtimeFanout, "subscribe">,
    send: (payload: string) => void,
  ) {
    const { signal } = input;
    let validUntil = 0;
    let renewAt = 0;
    let generation = 0;
    let checking = false;
    let listening = false;
    const held: string[] = [];
    // Invalidate synchronously on policy changes. Bound permission reuse on active streams
    // in case a signal was missed or the desktop grant was withdrawn independently.
    async function refresh() {
      if (checking || signal.aborted) return;
      checking = true;
      try {
        do {
          const version = generation;
          const requestedAt = performance.now();
          const deadline = deadlineSignal(LIVE_SCREEN_READ_MS, signal);
          await withAbort(
            Promise.all([runAsTenant(actor, () => requireAccess(deadline)), checkGrant()]),
            deadline,
          );
          if (signal.aborted) return;
          if (version !== generation) continue;
          const now = performance.now();
          validUntil = now + 1000;
          // Start one round trip plus a little frame jitter early, only on active audio.
          // Cap the lead so a slow device cannot cause continuous authorization checks.
          renewAt = validUntil - Math.min(200, now - requestedAt + 40);
          for (const payload of held) send(payload);
          held.length = 0;
          return;
        } while (!signal.aborted);
      } finally {
        checking = false;
      }
    }
    function recheck() {
      void refresh().catch((error: unknown) => {
        validUntil = 0;
        held.length = 0;
        listening = false;
        if (!signal.aborted)
          input.refused(
            refusal(error) ??
              new ClientError("SERVICE_UNAVAILABLE", "Screen control is unavailable."),
          );
      });
    }
    const unsubscribe = await realtime.subscribe(
      spaceChangesTopic(accountPreferencesChangesScope(actor.userId)),
      (kind) => {
        if (kind !== "preferences" && kind !== "") return;
        generation++;
        validUntil = 0;
        held.length = 0;
        if (listening) recheck();
      },
    );
    const stop = () => void bestEffort("live-screen.unsubscribe", unsubscribe());
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    listening = true;
    await refresh();
    return (payload: string) => {
      if (signal.aborted || !listening) return;
      const now = performance.now();
      if (!checking && now >= renewAt) recheck();
      if (now < validUntil) return send(payload);
      // The bridge also limits inbound bytes. Never accumulate an unbounded number of frames.
      if (held.length < 80) held.push(payload);
    };
  }

  // Dictation can insert commas between words. Normalize both sides so two
  // labels that differ only in punctuation still require the caller to choose.
  function spokenLabel(text: string) {
    return text
      .trim()
      .toLowerCase()
      .replace(/(\p{L}), +(?=\p{L})/gu, "$1 ");
  }

  function requestedControl(rows: ReturnType<typeof controlRows>) {
    const spoken = spokenLabel(requestText);
    const matches = rows.filter(({ label, role }) => {
      const name = label && spokenLabel(label);
      if (!name?.trim()) return false;
      return (
        spoken === `click ${name}` ||
        spoken === `click the ${name} ${role.toLowerCase()}` ||
        (role.toLowerCase() === "tab" && spoken === `select the ${name} tab`)
      );
    });
    const control = matches[0];
    return matches.length === 1 &&
      control &&
      /^(button|tab|link|combobox|textfield|searchfield|checkbox)$/i.test(control.role)
      ? control
      : undefined;
  }

  function tryDirect() {
    if (
      !input.onApp ||
      !input.onDirect ||
      !current ||
      !finalText ||
      pending ||
      (busy && !decision) ||
      direct ||
      acted ||
      switched
    )
      return false;
    const signal = AbortSignal.any([current.signal, input.signal]);
    if (signal.aborted) return false;
    const destination = liveDestination(finalText);
    const rows = view?.treeComplete && view.snapshot ? controlRows(view.tree) : [];
    const button = requestedControl(rows);
    // Only a literal caller command can send a single app key. Never expose
    // keystrokes to the model or to drivers that type into the global focus.
    const key =
      view?.snapshot && view.canPressKey
        ? /^press (?:the )?([a-z]|escape)(?: key)?$/.exec(requestText)?.[1]
        : undefined;
    if (
      !destination &&
      !key &&
      (!button ||
        rows.some(
          (row) =>
            row !== button && spokenLabel(row.label ?? "") === spokenLabel(button.label ?? ""),
        ))
    )
      return false;
    // A model guess can be waiting for approval when the full command arrives.
    // Retire it before starting the caller's exact action.
    direct = true;
    decision?.finish(false);
    input.onDirect();
    const onApp = input.onApp;
    const executeDirect = async () => {
      if (destination) {
        await runAsTenant(actor, () => requireAccess(signal));
        watching?.abort();
        view = undefined;
        const next = await desktopApp(signal, destination);
        if (!next || signal.aborted) return false;
        app = next.app;
        selection = undefined;
        onApp(next.name);
        return true;
      }
      const action = key
        ? { kind: "key" as const, key }
        : button && { kind: "click" as const, element: button.element };
      if (!action) return false;
      const result = await runAsTenant(actor, () => performAction(action, signal));
      return result?.completed === 1 && !result.error;
    };
    void executeDirect()
      .catch((error: unknown) => {
        const denied = refusal(error);
        if (denied && !signal.aborted) input.refused(denied);
        return false;
      })
      .then((ok) => {
        if (signal.aborted) return;
        getLogger().info("live_screen.direct_result", {
          action: destination ? "open" : key ? "key" : "click",
          ok,
          elapsedMs: Math.round(performance.now() - started),
        });
        if (!ok)
          input.onResult?.(destination ? SCREEN_REPLIES.switchFailed : SCREEN_REPLIES.unavailable);
      });
    return true;
  }

  return {
    openAudio,
    prepare,
    preview,
    decide(id: string, allow: boolean) {
      if (decision?.id === id) decision.finish(allow);
    },
    transcript(text: string) {
      finalText = text;
      requestText = text
        .trim()
        .replace(/[.!?]+$/, "")
        .toLowerCase();
      // A spoken app command never needs to wait for the previous app's tree.
      if (pending && reading && input.onApp && input.onDirect && liveDestination(text)) {
        reading.abort();
        pending = undefined;
      }
      // A tool call can arrive before the final transcript of the same utterance.
      if (decision?.matches?.()) decision.finish(true);
      else tryDirect();
    },
    begin(afterView?: (direct: boolean) => void, typed?: string, turn?: number) {
      direct = false;
      finalText = "";
      current?.abort();
      current = new AbortController();
      const signal = AbortSignal.any([current.signal, input.signal]);
      view = undefined;
      busy = false;
      acted = false;
      switched = false;
      refreshed = false;
      requestText = "";
      partial = "";
      previewed = false;
      started = performance.now();
      const skip = !app || (typed && input.onApp && input.onDirect && liveDestination(typed));
      if (skip || !typed || draft?.turn !== turn) draft?.controller.abort();
      reading = !skip && !typed ? new AbortController() : undefined;
      const readSignal = reading ? AbortSignal.any([signal, reading.signal]) : signal;
      pending = skip ? Promise.resolve("") : run({ kind: "observe" }, readSignal, turn);
      void pending.then((text) => {
        if (readSignal.aborted) return;
        reading = undefined;
        pending = undefined;
        if (tryDirect()) {
          afterView?.(true);
          return;
        }
        if (text === undefined) return;
        if (view && !busy) {
          input.context(text);
          preview("");
        } else if (!view)
          input.context(
            JSON.stringify({
              revision,
              app,
              error: app ? SCREEN_REPLIES.unavailable : SCREEN_REPLIES.noApp,
            }),
          );
        afterView?.(false);
      });
    },
    async tool(args: Record<string, unknown>, currentResponse = false, cancellation?: AbortSignal) {
      const turn = current;
      if (direct || !turn || input.signal.aborted || cancellation?.aborted || busy) return;
      const signal = AbortSignal.any([
        turn.signal,
        input.signal,
        ...(cancellation ? [cancellation] : []),
      ]);
      const { revision: requested, ...raw } = args;
      if (pending) {
        if (!currentResponse) return;
        const result = await pending;
        return signal.aborted ? undefined : result;
      }
      if (
        input.onApp &&
        !switched &&
        raw.kind === "switch" &&
        currentResponse &&
        requested === revision &&
        typeof raw.app === "string" &&
        raw.app.trim() &&
        raw.app.length <= 120 &&
        !/[\p{Cc}\p{Cf}]/u.test(raw.app)
      ) {
        const name = raw.app.trim();
        const matches = () =>
          requestText === `switch to ${name.toLowerCase()}` ||
          requestText === `open ${name.toLowerCase()}` ||
          requestText === `go to ${name.toLowerCase()}`;
        busy = true;
        try {
          // Re-selecting the current grant needs only a fresh observation.
          if (name.toLowerCase() === app.toLowerCase()) {
            switched = true;
            return await run({ kind: "observe" }, signal);
          }
          if (!matches() && !(await confirm(name, undefined, signal, matches, true)))
            return signal.aborted ? undefined : SCREEN_REPLIES.declined;
          await runAsTenant(actor, () => requireAccess(signal));
          switched = true;
          watching?.abort();
          view = undefined;
          const next = await desktopApp(signal, name);
          if (signal.aborted) return;
          if (!next) return SCREEN_REPLIES.switchFailed;
          app = next.app;
          selection = undefined;
          input.onApp(next.name);
          return await run({ kind: "observe" }, signal);
        } catch (error) {
          if (signal.aborted) return;
          const denied = refusal(error);
          if (denied) input.refused(denied);
          return SCREEN_REPLIES.switchFailed;
        } finally {
          if (current === turn) busy = false;
        }
      }
      if (raw.kind === "switch") return;
      if (!view?.snapshot) {
        const read = observe.safeParse(raw);
        if (!currentResponse || !read.success) return;
        busy = true;
        try {
          return await run(read.data, signal);
        } finally {
          if (current === turn) busy = false;
        }
      }
      if (requested !== revision) {
        if (!currentResponse || refreshed) return;
        refreshed = true;
        return run("refresh", signal);
      }
      if (
        raw.kind === "highlight" &&
        typeof raw.label === "string" &&
        raw.label.trim() &&
        raw.label.length <= 160 &&
        controlRows(view.tree).some((row) => row.label === raw.label)
      ) {
        return run({ kind: "highlight", label: raw.label }, signal);
      }
      const parsed = command.safeParse(raw);
      if (!parsed.success) return SCREEN_REPLIES.stale;
      const action = parsed.data;
      busy = true;
      previewed = true;
      try {
        if (action.kind !== "observe") {
          const rows = controlRows(view.tree);
          const matches = rows.filter((row) => row.element === action.element);
          const control = matches[0];
          if (!control || matches.length !== 1) return SCREEN_REPLIES.stale;
          if (action.kind !== "scroll") {
            const label = control.label;
            if (
              view.treeComplete !== true ||
              !label?.trim() ||
              rows.some(
                (row) => row !== control && spokenLabel(row.label ?? "") === spokenLabel(label),
              )
            )
              return SCREEN_REPLIES.ambiguous;
            if (action.kind === "click" && action.label !== undefined && action.label !== label)
              return SCREEN_REPLIES.stale;
            const direct =
              action.kind === "click" && !acted
                ? () => requestedControl(rows) === control
                : undefined;
            if (
              !direct?.() &&
              !(await confirm(
                label,
                action.kind === "set" ? action.value : undefined,
                signal,
                direct,
              ))
            )
              return signal.aborted ? undefined : SCREEN_REPLIES.declined;
            if (signal.aborted) return;
          }
        }
        const result = await run(
          action.kind === "click" ? { kind: "click", element: action.element } : action,
          signal,
        );
        return signal.aborted ? undefined : result;
      } finally {
        if (current === turn) busy = false;
      }
    },
  };
}
