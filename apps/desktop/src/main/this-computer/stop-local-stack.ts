import type {
  DesktopInstanceMode,
  DesktopLocalStackPhase,
  DesktopLocalStackState,
} from "@rakazo/contracts";
import type { MenuItemConstructorOptions } from "electron";
import { t } from "../i18n.js";
import { managedLocalOpenUrl } from "../setup/setup-config.js";
import { reportDesktopError } from "../system/monitoring.js";
import type { StackController } from "./local-stack.js";

/**
 * Quit and Stop Bots applies whenever the app manages a local stack: connected in `new`
 * mode, or one that may still be running while a switch away from it stops it.
 */
export function stackStopAvailable(
  mode: DesktopInstanceMode | null | undefined,
  stackRunning: boolean,
): boolean {
  return mode === "new" || stackRunning;
}

export function quitAndStopBotsItem(input: {
  mode: DesktopInstanceMode | null | undefined;
  stackRunning: boolean;
  /** Deactivates local computer access and stops the stack. */
  stop: () => Promise<DesktopLocalStackState>;
  quit: () => void;
  rebuildMenu: () => void;
}): MenuItemConstructorOptions {
  return {
    id: "quit-and-stop-bots",
    label: t("Quit and Stop Bots"),
    visible: stackStopAvailable(input.mode, input.stackRunning),
    // A plain quit leaves the stack running (bots are always on); this is the explicit off switch.
    click: () => {
      const stopped = input.stop();
      // Immediate rebuild: deactivating computer access changes other menu items.
      input.rebuildMenu();
      // A failed stop stays open so its error can be read and retried. A rejected stop is
      // reported, so the menu's click handler never leaks an unhandled rejection.
      void stopped
        .then((state) => {
          if (state.phase !== "failed") input.quit();
        })
        .catch((error: unknown) => reportDesktopError(error, "desktop.menu"))
        .finally(() => input.rebuildMenu());
    },
  };
}

const STARTING = new Set<DesktopLocalStackPhase>([
  "checking-docker",
  "docker-not-running",
  "preparing",
  "pulling",
  "starting",
  "waiting-healthy",
]);

/**
 * The stop of a stack a server switch left behind. `decided` settles once the stack was left
 * alone or its stop began, so a later switch waits no longer than that. `settled` settles once
 * that stop has ended too, whether it succeeded or failed: a quit waits for it.
 */
export interface LeftBehindStop {
  decided: Promise<void>;
  settled: Promise<void>;
}

export interface LeftBehindStopInput {
  mode: DesktopInstanceMode | null | undefined;
  serverUrl: string | undefined;
  previousMode: DesktopInstanceMode | null | undefined;
  stack: Pick<
    StackController,
    "managedStackRunning" | "servesAddress" | "state" | "stop" | "webUrl"
  >;
  rebuildMenu: () => void;
}

/**
 * A stack an earlier session of this app left running is still the app's own, though this session
 * knows nothing of it yet, and so is one an earlier release of the app left behind, on another
 * image. When the server saved for this launch is the stack's own origin, or a loopback spelling
 * of it, the stack is asked about that address and taken back once it answers there: then Quit
 * and Stop Bots is offered, and the next switch to another server stops the stack. Any other
 * saved server is not asked.
 */
export async function reclaimSavedStack(
  stack: Pick<StackController, "servesAddress">,
  serverUrl: string,
): Promise<void> {
  await stack.servesAddress(serverUrl);
}

/**
 * Bots on a stack the user switched away from would keep running out of sight. The address the
 * person switched to is asked without the token, so this is safe whatever answers there.
 */
export function stopStackLeftBehind(input: LeftBehindStopInput): LeftBehindStop {
  // The stack's stop once one began. Until then nothing is to be waited for.
  let stopping: Promise<void> = Promise.resolve();
  const decided = stopStackUnlessChosen(input, (stop) => {
    stopping = stop;
  });
  return {
    decided,
    // A failed check leaves nothing to wait for; setup reports it where it awaits the decision.
    settled: decided.then(
      () => stopping,
      () => undefined,
    ),
  };
}

/** Leaves the stack alone when the chosen address is its own, and begins its stop otherwise. */
async function stopStackUnlessChosen(
  input: LeftBehindStopInput,
  begin: (stop: Promise<void>) => void,
): Promise<void> {
  if (input.mode === "new") return;
  // Leaving This computer always stops it: containers from an older version can still run
  // unflagged. A start still pulling or waiting for Docker has not launched anything yet, but would.
  // With nothing left to stop, no address is asked about either.
  if (
    input.previousMode !== "new" &&
    !input.stack.managedStackRunning() &&
    !STARTING.has(input.stack.state().phase)
  )
    return;
  const { serverUrl, stack } = input;
  // Its own address entered as an existing server still needs it running. So does a loopback
  // spelling of it, but only when the stack itself answers there: another server can hold that
  // other address. It is asked without the token, so that other server proves nothing and the
  // stop follows, also when the stack itself failed to start.
  if (serverUrl !== undefined) {
    if (managedLocalOpenUrl(serverUrl, stack.webUrl()) !== null) return;
    if (await stack.servesAddress(serverUrl)) return;
  }
  // A stop that only ended a reused stack changes no phase, so the settled state rebuilds the menu.
  begin(
    stack
      .stop()
      .catch((error: unknown) => reportDesktopError(error, "desktop.ipc"))
      .finally(() => input.rebuildMenu())
      .then(() => undefined),
  );
}

/**
 * A stack can start or stop without a server switch, so its lifecycle transitions must be
 * able to rebuild the menu. A phase transition is the signal, and the only thing kept is
 * the last phase — which changes solely through these transitions — so no cached
 * availability can drift from whatever the menu was last rebuilt around. Docker output
 * pushes a state change per line without changing the phase, and the menu does not
 * depend on those lines.
 */
export class StackStopMenuAvailability {
  private phase: DesktopLocalStackPhase | undefined;

  constructor(private readonly rebuildMenu: () => void) {}

  stackChanged(phase: DesktopLocalStackPhase): void {
    if (phase === this.phase) return;
    this.phase = phase;
    this.rebuildMenu();
  }

  /** A confirmed reuse changes no phase; rebuild around the new running state. */
  reuseConfirmed(): void {
    this.rebuildMenu();
  }
}
