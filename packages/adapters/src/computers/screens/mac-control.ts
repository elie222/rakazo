import { deadlineSignal, withAbort } from "@rakazo/core";
import { controlRows } from "./control-rows.js";
import type { HostScreenAction, HostScreenScope } from "./host-screen.js";
import { FOREGROUND_APPROVAL_MS, HostScreenError, LIVE_SCREEN_ACTION_MS } from "./host-screen.js";
import { FOREGROUND_UNANSWERED } from "./host-screen.prompt.js";

type ControlHelper = {
  lifetime: AbortSignal;
  request(message: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>>;
  stop(): void;
};

export type MacTarget = {
  pid: number;
  windowId: number;
  name: string;
  bundleId?: string;
  title?: string;
};

const stale = "Window changed or in use. Pause and observe again before continuing.";
const denied =
  "Foreground control requires clicking Allow on the Mac prompt (declined or timed out).";
const uncertain = "Dispatch uncertain. Verify the result. Do not repeat this action.";

// One helper owns the original AX references and listens for takeover from before
// the read until dispatch. A replacement process cannot reconstruct this lease.
export function macControl(start: (pid: number, windowId: number) => ControlHelper) {
  const pending = new Map<number, ReturnType<typeof begin>>();
  function begin(target: MacTarget, scope: HostScreenScope) {
    let stopped = false;
    const helper = start(target.pid, target.windowId);
    const controls = new Map<number, { role: string; label: string } | "foreground" | null>();
    const nonce = crypto.randomUUID();
    const timer = setTimeout(stop, 60_000);
    timer.unref();
    function stop() {
      clearTimeout(timer);
      if (pending.get(target.windowId)?.nonce === nonce) pending.delete(target.windowId);
      stopped = true;
      helper.stop();
    }
    async function send(step: string, data: Record<string, unknown>, signal: AbortSignal) {
      if (stopped) throw new HostScreenError(stale);
      const timeout = deadlineSignal(step === "approve" ? FOREGROUND_APPROVAL_MS : 3000);
      const bound = AbortSignal.any([signal, timeout]);
      let reply: Record<string, unknown>;
      try {
        reply = await withAbort(
          helper.request({ op: "control", nonce, step, ...data }, bound),
          bound,
        );
        bound.throwIfAborted();
        if (stopped) throw new HostScreenError(stale);
      } catch {
        throw new HostScreenError(step === "press" ? uncertain : stale);
      }
      if (reply.status === "element_outside_target_window") throw new HostScreenError(reply.status);
      if (reply.status === "uncertain") throw new HostScreenError(uncertain);
      if (reply.status === "unanswered") throw new HostScreenError(FOREGROUND_UNANSWERED);
      if (step === "approve" && reply.status === "denied") throw new HostScreenError(denied);
      if (reply.status !== "ok") throw new HostScreenError(stale);
    }
    function bind(tree: string, snapshot: string) {
      // Keep only the action labels. Field values stay out of the input monitor.
      for (const { element, role, label } of controlRows(tree)) {
        if (controls.has(element)) {
          controls.set(element, null);
          continue;
        }
        const pressable = /^(Button|MenuButton|PopUpButton|MenuItem|CheckBox|RadioButton)$/.test(
          role,
        );
        controls.set(
          element,
          pressable && label && label.length <= 200 ? { role: `AX${role}`, label } : "foreground",
        );
      }
      lease.snapshot = snapshot;
    }
    const lease = {
      nonce,
      target,
      scope,
      send,
      stop,
      bind,
      controls,
      lifetime: helper.lifetime,
      snapshot: "",
      busy: false,
    };
    return lease;
  }
  return {
    // Freeze the eligible observations before resolving the app asynchronously.
    // A pending action must never inherit a newer observation of the same window.
    capture() {
      const observed = new Map([...pending].filter(([, entry]) => entry.snapshot && !entry.busy));
      return (windowId: number) => {
        const entry = observed.get(windowId);
        if (!entry?.snapshot || pending.get(windowId) !== entry) throw new HostScreenError(stale);
      };
    },
    async observe(target: MacTarget, scope: HostScreenScope, signal: AbortSignal) {
      pending.get(target.windowId)?.stop();
      const lease = begin(target, scope);
      pending.set(target.windowId, lease);
      try {
        await lease.send("begin", { bot: scope.botName }, signal);
        return lease;
      } catch {
        lease.stop();
        signal.throwIfAborted();
        // A read is still useful when the window cannot safely be driven.
      }
    },
    async execute(
      target: MacTarget,
      scope: HostScreenScope,
      snapshot: string | undefined,
      action: HostScreenAction,
      revalidate: (signal: AbortSignal) => Promise<void>,
      dispatch: (signal: AbortSignal) => Promise<void>,
    ) {
      const lease = pending.get(target.windowId);
      if (
        (!scope.runId && !scope.liveGrant) ||
        !lease ||
        !snapshot ||
        lease.snapshot !== snapshot ||
        lease.target.pid !== target.pid ||
        lease.target.bundleId !== target.bundleId ||
        lease.target.title !== target.title ||
        lease.scope.botId !== scope.botId ||
        lease.scope.runId !== scope.runId ||
        lease.scope.liveGrant !== scope.liveGrant
      )
        throw new HostScreenError(stale);
      if (lease.busy) throw new HostScreenError(stale);
      lease.busy = true;
      try {
        // Keep input cancellation connected until the driver acknowledges dispatch.
        const signal = AbortSignal.any([scope.signal, lease.lifetime]);
        if (signal.aborted) throw new HostScreenError(stale);
        if (
          action.kind === "click" &&
          action.element !== undefined &&
          !action.double &&
          action.button !== "right"
        ) {
          const control = lease.controls.get(action.element);
          if (!control) throw new HostScreenError("No unique accessible control. Observe again.");
          if (control !== "foreground") {
            await lease.send("press", control, signal);
            return;
          }
        }
        const started = performance.now();
        if (action.kind !== "fill") await lease.send("approve", {}, signal);
        const execution =
          scope.liveGrant && action.kind !== "fill"
            ? deadlineSignal(LIVE_SCREEN_ACTION_MS, signal)
            : signal;
        await revalidate(execution);
        await lease.send(action.kind === "fill" ? "fill" : "commit", {}, execution);
        execution.throwIfAborted();
        if (
          performance.now() - started >= FOREGROUND_APPROVAL_MS ||
          pending.get(target.windowId) !== lease
        )
          throw new HostScreenError(stale);
        try {
          await withAbort(dispatch(execution), execution);
        } catch (error) {
          if (
            error instanceof HostScreenError &&
            error.message.includes("element_outside_target_window")
          )
            throw error;
          throw new HostScreenError(uncertain);
        }
      } finally {
        lease.stop();
      }
    },
    close() {
      for (const lease of pending.values()) lease.stop();
    },
  };
}
