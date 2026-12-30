import { bestEffort } from "@rakazo/logging";
import { desktop } from "../desktop-state.js";
import { handleIpc } from "../ipc/ipc.js";
import { isManagedComputerRequest } from "./computer-access.js";
import {
  parsePhoneAccessConfig,
  readPhoneAccessConfig,
  readPhoneAccessState,
  writePhoneAccessConfig,
} from "./phone-access.js";

export function registerPhoneAccessIpc(stackDir: string) {
  let pendingUpdate: Promise<unknown> = Promise.resolve();
  const readState = () => readPhoneAccessState(stackDir, desktop.localStack.webUrl());
  const applyStart = async () => {
    let started = await desktop.localStack.start();
    // If start() joined an earlier attempt that read the previous config, start once more.
    if (started.phase === "ready" && !(await desktop.localStack.matchesDesiredStack())) {
      started = await desktop.localStack.start();
    }
    return started;
  };
  handleIpc("desktop.phoneAccess.state", async (event) =>
    isManagedComputerRequest(event) ? readState() : null,
  );
  handleIpc("desktop.phoneAccess.update", (event, rawConfig) => {
    if (!isManagedComputerRequest(event)) return Promise.resolve(null);
    const runUpdate = async () => {
      const parsed = parsePhoneAccessConfig(rawConfig);
      if (!parsed) throw new Error("Invalid phone access settings.");
      const previous = await readPhoneAccessConfig(stackDir);
      await writePhoneAccessConfig(stackDir, parsed);
      const started = await applyStart();
      if (started.phase !== "ready") {
        await bestEffort(
          "restore previous phone access config",
          writePhoneAccessConfig(stackDir, previous).then(() => applyStart()),
        );
        throw new Error(started.message ?? "Could not restart the local server.");
      }
      return readState();
    };
    const run = pendingUpdate.then(runUpdate, runUpdate);
    pendingUpdate = run;
    return run;
  });
}
