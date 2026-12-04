import { COMPUTER_CONTROL_ALREADY_HELD } from "@rakazo/contracts/computer";
import type { Result, Sources } from "../../app.contract.d.ts";
import { ApiError, reply, rpc } from "../api/client.ts";

type Computer = Result<"computer">;

const STATE_LABEL: Record<string, string> = {
  stopped: "Asleep",
  booting: "Starting…",
  running: "Running",
  suspended: "Asleep",
  error: "Needs attention",
};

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
> = {
  // The bot's computer: its state, and a still of its screen while it runs.
  computer: async ([botId], store): Promise<Computer> => {
    const status = await rpc(store, "computer/status", { botId });
    const running = status.state === "running";
    const preview =
      running && status.screenAvailable ? await rpc(store, "computer/preview", { botId }) : null;
    return {
      state: status.state,
      label: STATE_LABEL[status.state] ?? status.state,
      running,
      screen: preview?.image ?? "",
      screenAvailable: running && status.screenAvailable === true,
    };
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
