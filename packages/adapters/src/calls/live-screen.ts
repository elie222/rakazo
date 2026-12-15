import type { Actor } from "@rakazo/contracts";
import type { LiveScreenTarget } from "@rakazo/contracts/voice-live";
import type { ActionApprovalRule } from "@rakazo/core";
import { deadlineSignal, redactSecrets, resolveActionApprovalForTools } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { listApprovalRules, runAsTenant } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { z } from "zod";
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
import { approvedScreenApp, lastDeviceValue } from "../runs/tools/run-tools-user-computer.js";
import { SCREEN_REPLIES } from "./live-voice.prompt.js";

const element = z.number().int().min(0).max(100_000);
const command = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("observe") }),
  z.strictObject({ kind: z.literal("click"), element }),
  z.strictObject({ kind: z.literal("set"), element, value: z.string().max(4_000) }),
  z.strictObject({
    kind: z.literal("scroll"),
    element,
    direction: z.enum(["up", "down", "left", "right"]),
  }),
]);

export async function authorizeLiveScreen(
  prisma: PrismaClient,
  devices: UserDeviceGateway,
  actor: Actor,
  botId: string,
  target: LiveScreenTarget,
) {
  const { app, deviceId } = target;
  if (!app || userComputerAppName(app) !== app || !deviceId || deviceId.length > 64) return false;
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
    devices.pairedSince(actor.userId),
    listApprovalRules(prisma, actor),
  ]);
  if (
    !bot ||
    !device ||
    device.deviceId !== deviceId ||
    !hasScreenControl(device.platform) ||
    !pairedSince
  )
    return false;
  const resolved = resolveActionApprovalForTools({
    tools: [...USER_COMPUTER_SCREEN_TOOLS].map((name) => ({ name })),
    rules: rules as ActionApprovalRule[],
  });
  return (
    resolved.decision !== "deny" &&
    (await approvedScreenApp(prisma, actor, pairedSince, app.toLowerCase())) === "allow"
  );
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
  highlight: (label: string) => void;
  refused: () => void;
}) {
  const {
    devices,
    actor,
    botId,
    target: { app, deviceId },
  } = input;
  let current: AbortController | undefined;
  let view: HostScreenObservation | undefined;
  let revision = 0;
  let busy = false;
  let pending: Promise<string> | undefined;
  let started = 0;
  let acted = false;
  let partial = "";
  let previewed = false;

  // A partial transcript may change. Only point at a uniquely named control, never act.
  function preview(delta: string) {
    if (previewed || acted || busy || input.signal.aborted || !current) return;
    partial = (partial + delta).slice(-512);
    if (!view || !partial) return;
    const words = (text: string) =>
      text
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
    const spoken = ` ${words(partial)} `;
    let match: string | undefined;
    for (const [, label] of view.tree.matchAll(
      /\[\d+\]\s+(?:AX)?(?:button|link|checkbox|menuitem|textfield|tab)\s+"([^"\n]{1,160})"/gi,
    )) {
      if (!label) continue;
      const name = words(label);
      if (name.length < 3 || !spoken.includes(` ${name} `)) continue;
      if (match) return;
      match = label;
    }
    if (match) {
      previewed = true;
      input.highlight(match);
    }
  }

  function describe(observation: HostScreenObservation) {
    view = observation;
    return {
      revision: ++revision,
      app,
      selection: input.target.selection ? redactSecrets(input.target.selection, []) : undefined,
      tree: redactSecrets(observation.tree, []),
    };
  }

  async function watch(snapshot: string, turn: AbortSignal) {
    if (!input.image || input.target.shareImages !== true) return;
    const signal = deadlineSignal(10_000, turn);
    const frames = devices.request<string>(
      actor.userId,
      { botId, app, method: "screenWatch", snapshot },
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
        if (!signal.aborted) input.refused();
        return;
      }
      if (!signal.aborted) input.image(frame);
    }
  }

  async function execute(action: z.infer<typeof command>, signal: AbortSignal) {
    const snapshot = view?.snapshot;
    view = undefined;
    if (!(await input.authorize())) {
      if (!signal.aborted) input.refused();
      return SCREEN_REPLIES.unavailable;
    }
    signal.throwIfAborted();
    const request = { botId, app };
    if (action.kind === "observe") {
      const observation = await lastDeviceValue(
        devices.request<HostScreenObservation>(
          actor.userId,
          { ...request, method: "screenObserve", live: true },
          signal,
          deviceId,
        ),
      );
      signal.throwIfAborted();
      if (!observation.snapshot) return SCREEN_REPLIES.unavailable;
      return JSON.stringify(describe(observation));
    } else if (snapshot) {
      const first = !acted;
      if (first) {
        acted = true;
        getLogger().info("live_screen.first_dispatch", {
          elapsedMs: Math.round(performance.now() - started),
        });
      }
      const result = await lastDeviceValue(
        devices.request<HostScreenActResult>(
          actor.userId,
          { ...request, method: "screenAct", snapshot, actions: [action] },
          signal,
          deviceId,
        ),
      );
      signal.throwIfAborted();
      if (first && result.completed > 0)
        getLogger().info("live_screen.first_result", {
          elapsedMs: Math.round(performance.now() - started),
        });
      return JSON.stringify({
        completed: result.completed,
        view: result.observation?.snapshot ? describe(result.observation) : undefined,
      });
    }
    return SCREEN_REPLIES.unavailable;
  }

  function run(action: z.infer<typeof command>, signal: AbortSignal) {
    return runAsTenant(actor, () => execute(action, signal)).catch(
      () => SCREEN_REPLIES.unavailable,
    );
  }

  return {
    preview,
    begin(afterView?: () => void) {
      current?.abort();
      current = new AbortController();
      const signal = AbortSignal.any([current.signal, input.signal]);
      view = undefined;
      busy = false;
      acted = false;
      partial = "";
      previewed = false;
      started = performance.now();
      pending = run({ kind: "observe" }, signal);
      void pending.then((text) => {
        if (signal.aborted) return;
        pending = undefined;
        if (view && !busy) {
          input.context(text);
          preview("");
          if (view.canWatch && view.snapshot) {
            const snapshot = view.snapshot;
            void bestEffort(
              "live-screen.watch",
              runAsTenant(actor, () => watch(snapshot, signal)),
            );
          }
        }
        afterView?.();
      });
    },
    async tool(args: Record<string, unknown>) {
      const turn = current;
      if (!turn || input.signal.aborted || busy) return SCREEN_REPLIES.stale;
      const { revision: requested, ...raw } = args;
      if (
        raw.kind === "highlight" &&
        typeof raw.label === "string" &&
        raw.label.trim() &&
        raw.label.length <= 160 &&
        requested === revision &&
        view?.tree.includes(raw.label)
      ) {
        input.highlight(raw.label);
        return SCREEN_REPLIES.highlight;
      }
      const parsed = command.safeParse(raw);
      if (!parsed.success) return SCREEN_REPLIES.stale;
      const action = parsed.data;
      if (
        action.kind !== "observe" &&
        (!view?.snapshot || requested !== revision || !view.tree.includes(`[${action.element}]`))
      )
        return SCREEN_REPLIES.stale;
      busy = true;
      previewed = true;
      try {
        const result = await (pending ?? run(action, AbortSignal.any([turn.signal, input.signal])));
        return turn.signal.aborted || input.signal.aborted ? undefined : result;
      } finally {
        if (current === turn) busy = false;
      }
    },
  };
}
