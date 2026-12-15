import { dialog } from "electron";
import { appWindowTargets, desktop } from "../desktop-state.js";
import { t } from "../i18n.js";
import type { IpcCaller, IpcHandler } from "../ipc/ipc.js";
import { isManagedComputerRequest } from "./computer-access.js";
import { requestLocalComputerResources } from "./local-settings.js";
import { NativeStackController } from "./native-stack.js";

const restartUnavailable = () =>
  new Error("Local runtime restart requires an active app-managed local instance.");

/** Only the app window showing the app-managed local instance can confirm a native restart. */
function managedAppWindow() {
  const win = desktop.mainWindow;
  if (win === null || win.isDestroyed()) return null;
  return desktop.currentSetup?.mode === "new" &&
    appWindowTargets.get(win) === desktop.localStack?.webUrl()
    ? win
    : null;
}

/** Native confirmation for the destructive restart; Cancel is always the default. */
export async function confirmRestartLocalRuntime(): Promise<boolean> {
  const win = managedAppWindow();
  if (win === null) return false;
  const options: Electron.MessageBoxOptions = {
    type: "warning",
    title: t("Restart local runtime?"),
    message: t("Restart local runtime?"),
    detail: t(
      "Stop local computers first. Restarting interrupts running tasks and the local server.",
    ),
    buttons: [t("Cancel"), t("Restart")],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
  const result = await dialog.showMessageBox(win, options);
  return result.response === 1;
}

export function createLocalComputerResourcesHandler(deps: {
  isSwitching: () => boolean;
  target: () => Promise<{ origin: string; token: string } | null>;
  request: typeof fetch;
}): IpcHandler<"desktop.computer.localResources"> {
  const eligible = (event: IpcCaller, stack: NativeStackController) =>
    !deps.isSwitching() && isManagedComputerRequest(event) && desktop.localStack === stack;
  return async (event, input) => {
    if (!(desktop.localStack instanceof NativeStackController)) return null;
    const stack = desktop.localStack;
    if (!eligible(event, stack)) return null;
    const target = await deps.target();
    // A server switch while the target was prepared must not send the token or answer its page.
    if (target === null || !eligible(event, stack)) return null;
    return requestLocalComputerResources(target, input, deps.request);
  };
}

/**
 * Native main restarts the app-managed native stack after confirmation. The native stack verifies
 * its own runtime and refuses while local computers, unrelated containers or another runtime use
 * it. The window must show that stack, and both state and confirmations are rechecked.
 */
export function createRestartLocalRuntimeHandler(deps: {
  isSwitching: () => boolean;
  restart: () => Promise<void>;
  confirm?: () => Promise<boolean>;
}): IpcHandler<"desktop.computer.restartLocalRuntime"> {
  let operation: Promise<void> | null = null;
  const activeStack = (event: IpcCaller): NativeStackController | null => {
    if (deps.isSwitching() || !isManagedComputerRequest(event)) return null;
    const stack = desktop.localStack;
    if (!(stack instanceof NativeStackController)) return null;
    if (stack.state().phase !== "ready" || !stack.managedStackRunning()) return null;
    return stack;
  };
  return (event) => {
    const stack = activeStack(event);
    if (stack === null) return Promise.reject(restartUnavailable());
    if (operation !== null) return operation;
    const running = (async () => {
      if (!(await stack.matchesDesiredStack()) || activeStack(event) !== stack) {
        throw restartUnavailable();
      }
      const allowed = await (deps.confirm ?? confirmRestartLocalRuntime)();
      if (!allowed) return;
      // The dialog can stay open while the window moves to another server or the stack changes.
      if (!(await stack.matchesDesiredStack()) || activeStack(event) !== stack) {
        throw restartUnavailable();
      }
      await deps.restart();
    })().finally(() => {
      if (operation === running) operation = null;
    });
    operation = running;
    return running;
  };
}
