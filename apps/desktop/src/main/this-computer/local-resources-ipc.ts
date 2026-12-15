import { net } from "electron";
import { desktop } from "../desktop-state.js";
import { handleIpc } from "../ipc/ipc.js";
import {
  createLocalComputerResourcesHandler,
  createRestartLocalRuntimeHandler,
} from "./local-resources.js";
import { readStackToken } from "./local-stack.js";
import { NativeStackController } from "./native-stack.js";

/** Registers the desktop computer handlers that talk to the app-managed local stack. */
export function registerLocalComputerIpc(deps: { isSwitching: () => boolean; stackDir: string }) {
  handleIpc(
    "desktop.computer.localResources",
    createLocalComputerResourcesHandler({
      isSwitching: deps.isSwitching,
      target: async () => {
        if (!(desktop.localStack instanceof NativeStackController)) return null;
        const stack = desktop.localStack;
        const token = await readStackToken(deps.stackDir);
        if (!token || !(await stack.matchesDesiredStack())) return null;
        return { origin: new URL(stack.webUrl()).origin, token };
      },
      request: (input, init) =>
        net.fetch(input instanceof URL ? input.href : input, {
          ...init,
          bypassCustomProtocolHandlers: true,
        }),
    }),
  );
  handleIpc(
    "desktop.computer.restartLocalRuntime",
    createRestartLocalRuntimeHandler({
      isSwitching: deps.isSwitching,
      restart: async () => {
        const stack = desktop.localStack;
        if (!(stack instanceof NativeStackController)) {
          throw new Error("Local runtime restart requires an active app-managed local instance.");
        }
        await stack.restartLocalRuntime();
      },
    }),
  );
}
