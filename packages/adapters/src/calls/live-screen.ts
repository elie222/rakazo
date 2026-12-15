import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import type { LiveScreenTarget, ScreenApproval } from "@rakazo/contracts/voice-live";
import type { ActionApprovalRule } from "@rakazo/core";
import {
  abortableDelay,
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
  constructor() {
    super("FORBIDDEN", "Allow this app in a bot chat before using live control.");
  }
}

function controlRows(tree: string) {
  return tree.split("\n").flatMap((line) => {
    const row = line.match(/^\s*- \[(\d+)\] (\S+)(.*)$/);
    if (!row) return [];
    const [, number, role, rest] = row;
    const quoted = rest?.trimStart();
    let label: string | undefined;
    if (quoted?.startsWith('"')) {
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

function explicitButton(text: string, tree: string) {
  const request = text
    .trim()
    .replace(/[.!?]+$/, "")
    .toLowerCase();
  const rows = controlRows(tree);
  const matches = rows.filter(({ label }) => {
    const name = label?.toLowerCase();
    return name && (request === `click ${name}` || request === `click the ${name} button`);
  });
  const button = matches[0];
  if (!button || matches.length !== 1 || button.role.toLowerCase() !== "button") return;
  const { label, element: index } = button;
  if (
    !label?.trim() ||
    !element.safeParse(index).success ||
    /\b(send|delete|remove|erase|buy|purchase|pay|share|publish|submit|transfer|confirm|allow|approve)\b/i.test(
      label,
    ) ||
    rows.some(
      (row) =>
        row !== button &&
        (row.element === index || row.label?.trim().toLowerCase() === label.trim().toLowerCase()),
    )
  )
    return;
  return { element: index, label };
}

export async function liveScreenApprovalId(
  prisma: PrismaClient,
  devices: UserDeviceGateway,
  actor: Actor,
  botId: string,
  target: LiveScreenTarget,
  approvalId?: string,
) {
  const { app, deviceId } = target;
  if (!app || app.length > 200 || !deviceId || deviceId.length > 64) return;
  const [bot, device, pairedSince, rules] = await Promise.all([
    prisma.bot.findFirst({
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
    !bot ||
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

/** One app, one caller turn, and one consumable view. Speech invalidates the previous turn. */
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
  approval: (request?: ScreenApproval) => void;
  refused: (error: ClientError) => void;
}) {
  const {
    devices,
    actor,
    botId,
    target: { app, deviceId },
  } = input;
  let current: AbortController | undefined;
  let view: z.infer<typeof liveView> | undefined;
  let revision = 0;
  let busy = false;
  let pending: Promise<string | undefined> | undefined;
  let decision: { id: string; finish: (allow: boolean) => void } | undefined;
  let refreshed = false;
  let direct:
    | {
        revision: number;
        element: number;
        label: string;
        result: Promise<string | undefined>;
        claimed: boolean;
      }
    | undefined;
  let initialView = false;
  let watching: AbortController | undefined;

  function confirm(control: string, value: string | undefined, turn: AbortSignal) {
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
      decision = { id, finish };
      signal.addEventListener("abort", cancel, { once: true });
      input.approval({ id, control, value });
    });
  }
  let started = 0;
  let acted = false;
  let partial = "";
  let awaitingTranscript = new AbortController();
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

  function describe(raw: HostScreenObservation, signal: AbortSignal, query?: string) {
    const observation = liveView.parse(raw);
    if (query) observation.treeComplete = false;
    const { tree } = observation;
    const { selection } = input.target;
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
    const remaining = Math.floor(10_000 - (performance.now() - started));
    if (observation.canWatch && observation.snapshot && input.image && remaining > 0) {
      watching = new AbortController();
      const frames = deadlineSignal(remaining, AbortSignal.any([signal, watching.signal]));
      void watch(observation.snapshot, frames, input.image).catch((error: unknown) => {
        if (frames.aborted) return;
        const denied = refusal(error);
        if (denied) input.refused(denied);
        else getLogger().warn("live_screen.watch_failed", { reason: failureReason(error) });
      });
    }
    return {
      revision: ++revision,
      app,
      selection,
      tree,
    };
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
        if (!signal.aborted) input.refused(new LiveScreenDenied());
        return;
      }
      if (!signal.aborted) image(frame);
    }
  }

  async function requireAccess(signal: AbortSignal) {
    signal.throwIfAborted();
    if (!(await input.authorize())) throw new LiveScreenDenied();
    signal.throwIfAborted();
  }

  async function requestWindow<T>(request: HostComputerRequest, signal: AbortSignal) {
    // An action can include a follow-up read. Never replay it if the desktop fails to respond.
    // A search can need both a locator and a compact snapshot, plus the device round trip.
    const search = request.method === "screenObserve" && request.query;
    const deadline = requestDeadline(
      search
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

  async function execute(action: Operation, signal: AbortSignal) {
    if (action === "refresh" || action.kind === "highlight") {
      const cached = view;
      await requireAccess(signal);
      if (!cached || cached !== view) return;
      if (action !== "refresh") {
        input.highlight(action.label, cached.guideWindow);
        return SCREEN_REPLIES.highlight;
      }
      return JSON.stringify({ error: SCREEN_REPLIES.outdated, revision, app, tree: cached.tree });
    }
    initialView = false;
    const snapshot = view?.snapshot;
    watching?.abort();
    view = undefined;
    await requireAccess(signal);
    const request = { botId, app, liveGrant: input.target.liveGrant };
    if (action.kind === "observe") {
      const observation = await requestWindow<HostScreenObservation>(
        { ...request, method: "screenObserve", ...(action.query ? { query: action.query } : {}) },
        signal,
      );
      if (!observation.snapshot) return SCREEN_REPLIES.unavailable;
      await requireAccess(signal);
      return JSON.stringify(describe(observation, signal, action.query));
    } else if (snapshot) {
      const first = !acted;
      if (first) {
        acted = true;
        getLogger().info("live_screen.first_dispatch", {
          elapsedMs: Math.round(performance.now() - started),
        });
      }
      const result = await requestWindow<HostScreenActResult>(
        {
          ...request,
          method: "screenAct",
          snapshot,
          actions: [action],
          ...(direct ? { skipRefresh: true } : {}),
        },
        signal,
      );
      if (first && result.completed > 0)
        getLogger().info("live_screen.first_result", {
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
      return JSON.stringify({
        completed: result.completed,
        error: result.error ? SCREEN_REPLIES.unavailable : undefined,
        view: result.observation?.snapshot ? describe(result.observation, signal) : undefined,
      });
    }
    return SCREEN_REPLIES.unavailable;
  }

  function run(action: Operation, signal: AbortSignal) {
    return runAsTenant(actor, () => execute(action, signal)).catch((error: unknown) => {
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

  async function checkGrant() {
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
          const deadline = deadlineSignal(LIVE_SCREEN_READ_MS, signal);
          await withAbort(
            Promise.all([runAsTenant(actor, () => requireAccess(deadline)), checkGrant()]),
            deadline,
          );
          if (signal.aborted) return;
          if (version !== generation) continue;
          validUntil = performance.now() + 1000;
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
      if (signal.aborted) return;
      if (performance.now() < validUntil) return send(payload);
      // The bridge also limits inbound bytes. Never accumulate an unbounded number of frames.
      if (held.length < 80) held.push(payload);
      recheck();
    };
  }

  // Only a final command for one unique button in the original, complete view can race the model.
  function transcript(text: string) {
    awaitingTranscript.abort();
    if (!current || input.signal.aborted || busy || acted || direct) return;
    if (pending) {
      const turn = current;
      void pending.then(() => {
        if (current === turn) transcript(text);
      });
      return;
    }
    if (!initialView || !view?.treeComplete) return;
    const button = explicitButton(text, view.tree);
    if (!button) return;
    const { element: index, label } = button;
    const signal = AbortSignal.any([current.signal, input.signal]);
    const result = run({ kind: "click", element: index }, signal);
    direct = { revision, element: index, label, result, claimed: false };
  }

  return {
    openAudio,
    preview,
    decide(id: string, allow: boolean) {
      if (decision?.id === id) decision.finish(allow);
    },
    transcript,
    begin(afterView?: () => void) {
      current?.abort();
      current = new AbortController();
      const signal = AbortSignal.any([current.signal, input.signal]);
      view = undefined;
      busy = false;
      acted = false;
      refreshed = false;
      direct = undefined;
      initialView = false;
      partial = "";
      awaitingTranscript = new AbortController();
      previewed = false;
      started = performance.now();
      pending = run({ kind: "observe" }, signal);
      void pending.then((text) => {
        if (signal.aborted) return;
        pending = undefined;
        if (text === undefined) return;
        if (view && !busy) {
          initialView = true;
          input.context(text);
          preview("");
        } else if (!view)
          input.context(JSON.stringify({ revision, app, error: SCREEN_REPLIES.unavailable }));
        afterView?.();
      });
    },
    async tool(args: Record<string, unknown>, currentResponse = false, cancellation?: AbortSignal) {
      const turn = current;
      if (!turn || input.signal.aborted || cancellation?.aborted || busy) return;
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
      // Some models request a click just before the final transcript. Give that transcript
      // a chance to authorize it before showing a confirmation. A partial never authorizes.
      if (
        currentResponse &&
        raw.kind === "click" &&
        partial &&
        !awaitingTranscript.signal.aborted
      ) {
        await abortableDelay(500, AbortSignal.any([signal, awaitingTranscript.signal]));
        if (signal.aborted || busy) return;
      }
      if (direct && raw.kind !== "observe") {
        const click = command.safeParse(raw).data;
        if (
          direct.claimed ||
          requested !== direct.revision ||
          click?.kind !== "click" ||
          click.element !== direct.element ||
          (click.label !== undefined && click.label !== direct.label)
        )
          return;
        direct.claimed = true;
        const result = await direct.result;
        return signal.aborted ? undefined : result;
      }
      if (direct) {
        await direct.result;
        if (signal.aborted || busy) return;
      }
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
                (row) =>
                  row !== control && row.label?.trim().toLowerCase() === label.trim().toLowerCase(),
              )
            )
              return SCREEN_REPLIES.ambiguous;
            if (action.kind === "click" && action.label !== undefined && action.label !== label)
              return SCREEN_REPLIES.stale;
            // A late transcript must not override a decision already shown to the caller.
            initialView = false;
            if (!(await confirm(label, action.kind === "set" ? action.value : undefined, signal)))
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
