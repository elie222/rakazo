import { randomUUID } from "node:crypto";
import { deadlineSignal } from "@rakazo/core";
import { canTakeScreenLease } from "@rakazo/core/node/screen-lease";
import { getLogger } from "@rakazo/logging";
import type Docker from "dockerode";
import { screenPorts } from "./computer-spec.js";
import { docker, teamScreenLimit } from "./context.js";
import { runContainerCommand } from "./exec.js";
import { managedContainer } from "./identity.js";
import { rejoinComputerNetwork } from "./networks.js";
import type { ScreenAssignment } from "./supervisor-logic.js";
import {
  BROWSER_EGRESS_PROXY_CONFIGURED_EXIT,
  browserProfilePathForScreen,
  clearComputerScreenRegistry,
  clearStaleBrowserEgressCommand,
  completeWarmReleasedScreen,
  currentComputerScreens,
  ensureScreenCommand,
  installBrowserEgressCommand,
  interactiveScreenCommand,
  nextScreenIndex,
  oldestIdleScreen,
  releaseAssignedScreen,
  resetManagedScreensCommand,
  retireBrowserEgressCommand,
  retryFailedScreenTeardown,
  SCREEN_IDLE_MS,
  screenIsIdle,
  screenRecentlyEnsured,
  screenReleaseStopCommand,
  stopExtraScreenCommand,
  teardownReleasedScreen,
  withKeyedLock,
} from "./supervisor-logic.js";

export const computerScreens = new Map<string, Map<string, ScreenAssignment>>();
// Container start time each screen registry was built under; see currentComputerScreens.
export const computerScreenBoots = new Map<string, string>();
// Active or in-flight browser-egress lease per (containerId, screenKey) on the current boot.
const computerBrowserEgress = new Map<string, Map<string, string>>();
const computerScreenLocks = new Map<string, Promise<unknown>>();
type IdleScreenTimer = {
  slot: ScreenAssignment;
  idleAt: number;
  timer: ReturnType<typeof setTimeout>;
};
const idleScreenTimers = new Map<string, Map<string, IdleScreenTimer>>();
const IDLE_SCREEN_CLOSE_TIMEOUT_MS = 15_000;

// Removal ends stuck screen commands. Never wait for them under the lifecycle lock,
// but clear again if an in-flight setup publishes its old boot marker on the way out.
export function forgetRemovedComputerScreens(id: string) {
  const clear = () => {
    clearComputerScreenRegistry(computerScreens, computerScreenBoots, id);
    computerBrowserEgress.delete(id);
    armIdleScreenTimers(id);
  };
  clear();
  void computerScreenLocks.get(id)?.then(clear);
}

// Serialize screen claim/release/cancel for one computer so a restart-orphan
// cancel cannot race a replacement claim and kill the newer Chromium session.
// A section that changed the registry ends by arming one timer per idle screen.
export async function withComputerScreenLock<T>(
  computerId: string,
  task: () => Promise<T>,
): Promise<T> {
  return withKeyedLock(computerScreenLocks, computerId, async () => {
    try {
      return await task();
    } finally {
      armIdleScreenTimers(computerId);
    }
  });
}

function armIdleScreenTimers(computerId: string) {
  const assigned = computerScreens.get(computerId);
  const timers = idleScreenTimers.get(computerId) ?? new Map<string, IdleScreenTimer>();
  for (const [screenKey, scheduled] of timers) {
    const slot = assigned?.get(screenKey);
    if (screenIsIdle(slot) && slot === scheduled.slot && slot.idleAt === scheduled.idleAt) continue;
    clearTimeout(scheduled.timer);
    timers.delete(screenKey);
  }
  for (const [screenKey, slot] of assigned ?? []) {
    if (!screenIsIdle(slot)) continue;
    if (timers.has(screenKey)) continue;
    const timer = setTimeout(
      () => void closeIdleScreen(computerId, screenKey, timer),
      Math.max(0, slot.idleAt + SCREEN_IDLE_MS - Date.now()),
    );
    timer.unref();
    timers.set(screenKey, { slot, idleAt: slot.idleAt, timer });
  }
  if (timers.size === 0) idleScreenTimers.delete(computerId);
  else idleScreenTimers.set(computerId, timers);
}

async function closeIdleScreen(
  computerId: string,
  screenKey: string,
  timer: ReturnType<typeof setTimeout>,
) {
  await withComputerScreenLock(computerId, async () => {
    const timers = idleScreenTimers.get(computerId);
    const scheduled = timers?.get(screenKey);
    if (scheduled?.timer !== timer) return;
    timers?.delete(screenKey);
    const slot = computerScreens.get(computerId)?.get(screenKey);
    if (
      !screenIsIdle(slot) ||
      slot !== scheduled.slot ||
      slot.idleAt !== scheduled.idleAt ||
      Date.now() < slot.idleAt + SCREEN_IDLE_MS
    )
      return;
    const container = docker.getContainer(computerId);
    let info: Docker.ContainerInspectInfo | undefined;
    try {
      info = await container.inspect({ abortSignal: deadlineSignal(IDLE_SCREEN_CLOSE_TIMEOUT_MS) });
    } catch (error) {
      if ((error as { statusCode?: number })?.statusCode !== 404) {
        getLogger().error("computer idle screen inspection failed", error);
        slot.idleAt = Date.now();
        return;
      }
    }
    // A stopped or removed computer has no screen processes left to stop.
    if (!info?.State.Running) {
      clearComputerScreenRegistry(computerScreens, computerScreenBoots, computerId);
      return;
    }
    const assigned = currentComputerScreens(
      computerScreens,
      computerScreenBoots,
      computerId,
      info.State.StartedAt,
    );
    if (assigned?.get(screenKey) !== slot) return;
    releaseAssignedScreen(assigned, screenKey);
    try {
      await teardownReleasedScreen(assigned, screenKey, slot.index, () =>
        runContainerCommand(
          container,
          ["bash", "-c", stopExtraScreenCommand(slot.index, screenKey)],
          {
            timeoutMs: IDLE_SCREEN_CLOSE_TIMEOUT_MS,
          },
        ),
      );
    } catch (error) {
      getLogger().error("computer idle screen failed to close", error);
      completeWarmReleasedScreen(assigned, screenKey, slot.index, Date.now());
    }
  });
}

export async function managedScreen(
  id: string,
  botId: string | undefined,
  spaceId: string | undefined,
  screenId: string | undefined,
  screenLeaseId: string | undefined,
  restoreControl = true,
  reuseRecent = false,
) {
  const { container } = await managedContainer(id, botId, spaceId);
  return withComputerScreenLock(id, async () => {
    if (reuseRecent) {
      const recent = await recentManagedScreen(id, container, botId, screenId, screenLeaseId);
      if (recent) return recent;
    }
    const screen = await ensureManagedScreen(
      id,
      container,
      botId,
      screenId,
      screenLeaseId,
      restoreControl,
    );
    return { ...screen, reused: false };
  });
}

/** Skip the setup script for a screen set up moments ago on this boot; callers hold the screen lock. */
async function recentManagedScreen(
  id: string,
  container: Docker.Container,
  botId: string | undefined,
  screenId: string | undefined,
  screenLeaseId: string | undefined,
) {
  const info = await container.inspect();
  const startedAt = info.State?.StartedAt;
  const assigned = currentComputerScreens(computerScreens, computerScreenBoots, id, startedAt);
  const screenKey = screenId || botId || id;
  const slot = assigned?.get(screenKey);
  if (!assigned || !startedAt || computerScreenBoots.get(id) !== startedAt) return undefined;
  if (!slot?.viewToken || !screenRecentlyEnsured(slot, Date.now())) return undefined;
  // Still fence the lease: an older execution must not drive this screen.
  if (screenLeaseId && !canTakeScreenLease(slot.leaseId, screenLeaseId)) {
    throw new Error("This Team Computer screen is owned by a newer execution.");
  }
  const activeEgress = computerBrowserEgress.get(id)?.get(screenKey);
  if (activeEgress && screenLeaseId && !canTakeScreenLease(activeEgress, screenLeaseId)) {
    throw new Error("This Team Computer screen is owned by a newer execution.");
  }
  // A newer lease must run setup so any previous browser-egress route is retired.
  if (activeEgress && screenLeaseId && activeEgress !== screenLeaseId) return undefined;
  const index = nextScreenIndex(assigned, screenKey, screenLeaseId, teamScreenLimit);
  return {
    container,
    info,
    layout: screenPorts(index),
    index,
    screenKey,
    browserProfile: browserProfilePathForScreen(screenKey),
    viewToken: slot.viewToken,
    reused: true,
  };
}

export async function ensureManagedScreen(
  id: string,
  container: Docker.Container,
  botId: string | undefined,
  screenId: string | undefined,
  screenLeaseId: string | undefined,
  restoreControl = true,
) {
  // Docker can restart independently of the supervisor's screen lock.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const screen = await ensureManagedScreenAttempt(
      id,
      container,
      botId,
      screenId,
      screenLeaseId,
      restoreControl,
    );
    const info = await container.inspect();
    if (info.State?.StartedAt === screen.info.State?.StartedAt) {
      // Confirm the pending boot marker only after setup completes against the same boot.
      if (info.State?.StartedAt) computerScreenBoots.set(id, info.State.StartedAt);
      const slot = computerScreens.get(id)?.get(screen.screenKey);
      if (slot) slot.ensuredAt = Date.now();
      try {
        await rejoinComputerNetwork(info);
      } catch (error) {
        getLogger().error("computer network rejoin failed", error);
      }
      return { ...screen, info };
    }
    clearComputerScreenRegistry(computerScreens, computerScreenBoots, id);
  }
  throw new Error("computer restarted during screen setup");
}

async function ensureScreenRegistry(
  id: string,
  container: Docker.Container,
  info: Docker.ContainerInspectInfo,
): Promise<Map<string, ScreenAssignment>> {
  let assigned = currentComputerScreens(
    computerScreens,
    computerScreenBoots,
    id,
    info.State?.StartedAt,
  );
  if (!assigned) {
    const reset = await runContainerCommand(container, [
      "bash",
      "-c",
      resetManagedScreensCommand(),
    ]);
    if (reset.code !== 0) throw new Error(reset.stderr || "computer screens failed to reset");
    assigned = new Map();
    computerScreens.set(id, assigned);
    computerBrowserEgress.delete(id);
    // Remember the inspected boot even if setup or teardown fails before confirmation.
    if (info.State?.StartedAt) computerScreenBoots.set(id, info.State.StartedAt);
  }
  return assigned;
}

function recordBrowserEgressLease(id: string, screenKey: string, leaseId: string) {
  let byScreen = computerBrowserEgress.get(id);
  if (!byScreen) {
    byScreen = new Map();
    computerBrowserEgress.set(id, byScreen);
  }
  byScreen.set(screenKey, leaseId);
}

function clearBrowserEgressLease(id: string, screenKey: string, expectedLeaseId?: string) {
  const byScreen = computerBrowserEgress.get(id);
  if (!byScreen) return;
  if (expectedLeaseId !== undefined && byScreen.get(screenKey) !== expectedLeaseId) return;
  byScreen.delete(screenKey);
  if (byScreen.size === 0) computerBrowserEgress.delete(id);
}

const BROWSER_EGRESS_TIMEOUT_MS = 60_000;

export async function configureManagedBrowserEgress(
  id: string,
  container: Docker.Container,
  botId: string | undefined,
  screenId: string | undefined,
  screenLeaseId: string,
  route: { relay: string; hosts: string[]; ticket: string },
  signal?: AbortSignal,
): Promise<{ active: boolean; operatorProxy?: boolean }> {
  return withComputerScreenLock(id, async () => {
    const info = await container.inspect();
    const assigned = await ensureScreenRegistry(id, container, info);
    const screenKey = screenId || botId || id;
    await retryFailedScreenTeardown(assigned, screenKey, screenLeaseId, async (index) =>
      runContainerCommand(container, ["bash", "-c", stopExtraScreenCommand(index, screenKey)]),
    );
    const slot = assigned.get(screenKey);
    if (slot?.leaseId && !canTakeScreenLease(slot.leaseId, screenLeaseId)) {
      throw new Error("This Team Computer screen is owned by a newer execution.");
    }
    const previousEgress = computerBrowserEgress.get(id)?.get(screenKey);
    if (previousEgress && !canTakeScreenLease(previousEgress, screenLeaseId)) {
      throw new Error("This Team Computer screen is owned by a newer execution.");
    }
    const previousEnsuredAt = slot?.ensuredAt;
    if (slot) delete slot.ensuredAt;
    recordBrowserEgressLease(id, screenKey, screenLeaseId);
    const restoreUnchanged = () => {
      if (slot && previousEnsuredAt !== undefined) slot.ensuredAt = previousEnsuredAt;
      if (previousEgress !== undefined) recordBrowserEgressLease(id, screenKey, previousEgress);
      else clearBrowserEgressLease(id, screenKey, screenLeaseId);
    };
    const deadline = deadlineSignal(BROWSER_EGRESS_TIMEOUT_MS, signal);
    const result = await runContainerCommand(
      container,
      ["bash", "-c", installBrowserEgressCommand(screenKey, screenLeaseId)],
      {
        fileInput: Buffer.from(JSON.stringify({ ...route, lease: screenLeaseId })),
        timeoutMs: BROWSER_EGRESS_TIMEOUT_MS,
        signal: deadline,
      },
    );
    if (result.code === 78) {
      restoreUnchanged();
      return { active: false };
    }
    if (result.code === BROWSER_EGRESS_PROXY_CONFIGURED_EXIT) {
      restoreUnchanged();
      return { active: false, operatorProxy: true };
    }
    if (result.code === 75) {
      restoreUnchanged();
      throw new Error("This Team Computer screen is owned by a newer execution.");
    }
    if (result.code !== 0) {
      throw new Error(
        result.stderr || "Could not confirm the desktop browser route was installed.",
      );
    }
    if (slot) {
      slot.leaseId = screenLeaseId;
      delete slot.idleAt;
    }
    return { active: true };
  });
}

async function ensureManagedScreenAttempt(
  id: string,
  container: Docker.Container,
  botId: string | undefined,
  screenId: string | undefined,
  screenLeaseId: string | undefined,
  restoreControl = true,
) {
  // Callers hold the screen lock: an inspection before waiting can describe an older boot.
  const info = await container.inspect();
  const assigned = await ensureScreenRegistry(id, container, info);
  const screenKey = screenId || botId || id;
  if (!assigned.has(screenKey)) {
    const usedIndexes = new Set([...assigned.values()].map((slot) => slot.index));
    const hasFreeIndex = Array.from({ length: teamScreenLimit }, (_, index) => index).some(
      (index) => !usedIndexes.has(index),
    );
    if (!hasFreeIndex) {
      const evictedScreenId = oldestIdleScreen(assigned, teamScreenLimit);
      const evicted = evictedScreenId ? assigned.get(evictedScreenId) : undefined;
      if (evictedScreenId && evicted) {
        const evictedIndex = releaseAssignedScreen(assigned, evictedScreenId, evicted.leaseId);
        if (evictedIndex !== undefined) {
          await teardownReleasedScreen(assigned, evictedScreenId, evictedIndex, () =>
            runContainerCommand(container, [
              "bash",
              "-c",
              stopExtraScreenCommand(evictedIndex, evictedScreenId),
            ]),
          );
        }
      }
    }
  }
  await retryFailedScreenTeardown(assigned, screenKey, screenLeaseId, async (index) =>
    runContainerCommand(container, ["bash", "-c", stopExtraScreenCommand(index, screenKey)]),
  );
  const activeEgress = computerBrowserEgress.get(id)?.get(screenKey);
  if (activeEgress && screenLeaseId) {
    if (!canTakeScreenLease(activeEgress, screenLeaseId)) {
      throw new Error("This Team Computer screen is owned by a newer execution.");
    }
    if (activeEgress !== screenLeaseId) {
      const cleared = await runContainerCommand(container, [
        "bash",
        "-c",
        clearStaleBrowserEgressCommand(screenKey, screenLeaseId),
      ]);
      if (cleared.code === 75) {
        throw new Error("This Team Computer screen is owned by a newer execution.");
      }
      if (cleared.code !== 0) {
        throw new Error(cleared.stderr || "computer browser route failed to reset");
      }
      clearBrowserEgressLease(id, screenKey, activeEgress);
    }
  }
  const index = nextScreenIndex(assigned, screenKey, screenLeaseId, teamScreenLimit);
  const layout = screenPorts(index);
  const slot = assigned.get(screenKey)!;
  slot.viewToken ??= randomUUID();
  const viewToken = slot.viewToken;
  const ensured = await runContainerCommand(container, [
    "bash",
    "-c",
    ensureScreenCommand(index, screenKey, viewToken),
  ]);
  if (ensured.code !== 0) {
    const browserLog = await runContainerCommand(container, [
      "bash",
      "-c",
      `tail -c 4000 /tmp/rakazo/screen-${layout.displayNumber}-browser.log 2>/dev/null || true`,
    ]).catch(() => ({ stdout: "", stderr: "", code: 1 }));
    releaseAssignedScreen(assigned, screenKey);
    await teardownReleasedScreen(assigned, screenKey, index, () =>
      runContainerCommand(container, ["bash", "-c", stopExtraScreenCommand(index, screenKey)]),
    );
    if (assigned.size === 0) clearComputerScreenRegistry(computerScreens, computerScreenBoots, id);
    const detail = [ensured.stderr, browserLog.stdout].filter(Boolean).join("\n").trim();
    throw new Error(detail || `computer screen ${layout.display} failed to start`);
  }
  // Ensuring the view must also recover an active human lease after its VNC process dies.
  if (restoreControl && slot.controlToken) {
    await setInteractiveScreen(container, true, slot.controlToken, layout);
  }
  return {
    container,
    info,
    layout,
    index,
    screenKey,
    browserProfile: browserProfilePathForScreen(screenKey),
    viewToken,
  };
}

async function retireManagedBrowserEgress(
  id: string,
  container: Docker.Container,
  screenId: string,
  screenLeaseId: string | undefined,
): Promise<void> {
  const result = await runContainerCommand(container, [
    "bash",
    "-c",
    retireBrowserEgressCommand(screenId, screenLeaseId),
  ]);
  if (result.code !== 0 && result.code !== 75) {
    throw new Error(result.stderr || "computer browser route failed to stop");
  }
  if (result.code === 0) clearBrowserEgressLease(id, screenId);
}

export async function releaseManagedScreen(
  id: string,
  container: Docker.Container,
  screenId: string,
  options: {
    screenLeaseId?: string;
    keepScreenWarm: boolean;
    cancelRunWork: boolean;
    browserEgressActive: boolean;
  },
): Promise<void> {
  const { screenLeaseId, keepScreenWarm, cancelRunWork, browserEgressActive } = options;
  await withComputerScreenLock(id, async () => {
    const info = await container.inspect();
    const assigned = currentComputerScreens(
      computerScreens,
      computerScreenBoots,
      id,
      info.State?.StartedAt,
    );
    const index = assigned ? releaseAssignedScreen(assigned, screenId, screenLeaseId) : undefined;
    if (keepScreenWarm) {
      if (assigned && index !== undefined) {
        let controlReleased = false;
        try {
          const control = await runContainerCommand(container, [
            "bash",
            "-c",
            interactiveScreenCommand(false, undefined, screenPorts(index)),
          ]);
          controlReleased = control.code === 0;
          if (controlReleased && browserEgressActive) {
            await retireManagedBrowserEgress(id, container, screenId, screenLeaseId);
          }
        } catch {
          // If revocation or route teardown is uncertain, full teardown is safer.
          controlReleased = false;
        }
        if (controlReleased) {
          completeWarmReleasedScreen(assigned, screenId, index, Date.now());
        } else {
          await teardownReleasedScreen(assigned, screenId, index, () =>
            runContainerCommand(container, ["bash", "-c", stopExtraScreenCommand(index, screenId)]),
          );
          clearBrowserEgressLease(id, screenId);
        }
      } else if (browserEgressActive && !assigned?.has(screenId)) {
        await retireManagedBrowserEgress(id, container, screenId, screenLeaseId);
      }
      return;
    }
    const stop = screenReleaseStopCommand(index, {
      hasRegistry: Boolean(assigned),
      cancelRunWork,
      screenId,
    });
    if (assigned && index !== undefined) {
      await teardownReleasedScreen(
        assigned,
        screenId,
        index,
        async () => {
          const result = await runContainerCommand(container, ["bash", "-c", stop]);
          if (result.code !== 0) return result;
          if (!cancelRunWork && browserEgressActive) {
            await retireManagedBrowserEgress(id, container, screenId, screenLeaseId);
          }
          return result;
        },
        { retainBrowser: !cancelRunWork },
      );
      if (cancelRunWork) clearBrowserEgressLease(id, screenId);
    } else if (stop) {
      const result = await runContainerCommand(container, ["bash", "-c", stop]);
      if (result.code !== 0) {
        throw new Error(result.stderr || "computer screen failed to stop");
      }
      if (browserEgressActive && !assigned?.has(screenId)) {
        await retireManagedBrowserEgress(id, container, screenId, screenLeaseId);
      }
    } else if (browserEgressActive && !assigned?.has(screenId)) {
      await retireManagedBrowserEgress(id, container, screenId, screenLeaseId);
    }
  });
}

export async function setInteractiveScreen(
  container: Docker.Container,
  interactive: boolean,
  controlToken: string | undefined,
  layout: ReturnType<typeof screenPorts>,
) {
  const result = await runContainerCommand(container, [
    "bash",
    "-c",
    interactiveScreenCommand(interactive, controlToken, layout),
  ]);
  if (result.code !== 0) throw new Error(result.stderr || "control screen failed to start");
  return interactive || !controlToken || result.stdout.includes("RAKAZO_CONTROL_RELEASED\n");
}
