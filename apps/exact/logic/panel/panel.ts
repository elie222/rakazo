import type { ComputerStatus, ComputerUpdate } from "@rakazo/contracts/computer";
import {
  COMPUTER_CONTROL_ALREADY_HELD,
  computerRepairAction,
  computerRepairBlocked,
} from "@rakazo/contracts/computer";
import type { Result, Sources } from "../../app.contract.d.ts";
import { ApiError, KEPT, Refusal, reply, rpc, serverBase } from "../api/client.ts";

type Computer = Result<"computer">;

const STATE_LABEL: Record<string, string> = {
  stopped: "Asleep",
  booting: "Starting…",
  running: "Running",
  suspended: "Asleep",
  error: "Needs attention",
};

const RECOVERY_STAGE_LABEL: Record<ComputerUpdate["stage"], string> = {
  preparing: "Getting ready",
  saving: "Saving your workspace",
  recreating: "Recreating the computer",
  restoring: "Restoring your workspace",
  reconnecting: "Reconnecting",
};

function repairAction(status: ComputerStatus, botId: string): "recover" | "reset" | "" {
  if (status.botId !== botId || status.runsOnUserMachine) return "";
  // The live screen can also fail while its machine is still running.
  const action = computerRepairAction(status);
  return status.state === "error" || (status.state === "running" && action === "recover")
    ? action
    : "";
}

function screenWebUrl(value: string | null | undefined): string {
  if (!value || !URL.canParse(value)) return "";
  const url = new URL(value);
  return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
    ? url.href
    : "";
}

export const panelSources: Pick<
  Sources,
  | "computer"
  | "liveComputerScreen"
  | "screenConnection"
  | "takeLiveComputerControl"
  | "releaseLiveComputerControl"
  | "pulseLiveComputerControl"
  | "startComputer"
  | "stopComputer"
  | "repairComputer"
  | "computerRecovery"
> = {
  // The bot's computer: its state, and a still of its screen while it runs.
  computer: async ([botId, spaceId], store): Promise<Computer> => {
    const scope = { space: spaceId || undefined };
    const status = await rpc(store, "computer/status", { botId }, scope);
    const running = status.state === "running";
    const preview =
      running && status.screenAvailable
        ? await rpc(store, "computer/preview", { botId }, scope)
        : null;
    return {
      computerId: status.computerId ?? "",
      state: status.state,
      label: STATE_LABEL[status.state] ?? status.state,
      running,
      screen: preview?.image ?? "",
      screenAvailable: running && status.screenAvailable === true,
      repair: repairAction(status, botId),
      repairBlocked: computerRepairBlocked(status),
    };
  },

  computerRecovery: async ([botId, spaceId, updateId], store) => {
    if (!botId || !spaceId) return { state: "", stage: "" };
    const updates = await rpc(store, "computer/updates", undefined, { space: spaceId });
    const update = updates.find(
      (update) =>
        update.action === "recover" &&
        (updateId ? update.id === updateId : update.botId === botId && update.status !== "failed"),
    );
    if (!update) return { state: "", stage: "" };
    return { state: update.status, stage: RECOVERY_STAGE_LABEL[update.stage] };
  },

  repairComputer: async ([botId, spaceId, action, expectedState, expectedComputerId], store) => {
    let updateId = "";
    const { error } = await reply(async () => {
      const scope = { space: spaceId, base: serverBase(store), token: store.get(KEPT.token) };
      if (!botId || !scope.space || !scope.token) throw new Refusal("Open the computer again.");
      const status = await rpc(store, "computer/status", { botId }, scope);
      if (
        !action ||
        !expectedComputerId ||
        status.computerId !== expectedComputerId ||
        status.state !== expectedState ||
        repairAction(status, botId) !== action ||
        computerRepairBlocked(status)
      )
        throw new Refusal("The computer changed. Check its status before trying again.");
      if (scope.base !== serverBase(store) || scope.token !== store.get(KEPT.token))
        throw new Refusal("Open the computer again.");
      if (action === "recover") {
        const update = await rpc(store, "computer/recover", { botId, expectedComputerId }, scope);
        updateId = update.id;
      } else if (action === "reset") {
        await rpc(
          store,
          "computer/reset",
          { botId, expectedComputerId },
          { ...scope, timeout: 120_000 },
        );
      }
    });
    return { updateId, error };
  },

  liveComputerScreen: async ([botId, spaceId, leaseId], store) => {
    const screen = await rpc(
      store,
      "computer/screenUrl",
      { botId, preview: !leaseId, viewOnly: !leaseId, controlLeaseId: leaseId || undefined },
      { space: spaceId },
    );
    return {
      loaded: true,
      leaseId,
      url: screenWebUrl(screen.url),
      externalUrl: screenWebUrl(screen.externalUrl),
    };
  },

  screenConnection: ([url, message]) => {
    try {
      const state: unknown = JSON.parse(message)?.rakazoScreen;
      return { url, ended: state === "failed" || state === "disconnected" };
    } catch {
      return { url, ended: false };
    }
  },

  takeLiveComputerControl: async ([botId, spaceId, move], store) => {
    let leaseId = "";
    let moveOffered = false;
    const { error } = await reply(async () => {
      try {
        const control = await rpc(
          store,
          "computer/takeover",
          { botId, existingLease: move ? "replace" : "reject" },
          { space: spaceId },
        );
        leaseId = control.leaseId;
      } catch (error) {
        moveOffered = error instanceof ApiError && error.code === COMPUTER_CONTROL_ALREADY_HELD;
        throw error;
      }
    });
    return { botId, spaceId, leaseId, moveOffered, error };
  },

  releaseLiveComputerControl: async ([botId, spaceId, leaseId], store) => {
    const { error } = await reply(async () => {
      await rpc(store, "computer/release", { botId, leaseId }, { space: spaceId });
    });
    return { leaseId, error };
  },

  pulseLiveComputerControl: async ([botId, spaceId, leaseId], store) => {
    try {
      await rpc(
        store,
        "computer/heartbeat",
        { botId, controlLeaseId: leaseId },
        { space: spaceId },
      );
      return { leaseId, ended: false };
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) return { leaseId, ended: true };
      throw error;
    }
  },

  startComputer: ([botId], store) =>
    reply(async () => {
      await rpc(store, "computer/boot", { botId });
    }),

  stopComputer: ([botId], store) =>
    reply(async () => {
      await rpc(store, "computer/stop", { botId });
    }),
};
